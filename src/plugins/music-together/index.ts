import prompt from 'custom-electron-prompt';

import { t } from '@/i18n';
import { createAddToToastAction } from '@/plugins/utils/renderer';
import promptOptions from '@/providers/prompt-options';
import { createPlugin } from '@/utils';
import { waitForElement } from '@/utils/wait-for-element';

import { Connection, type ConnectionEventUnion } from './connection';
import { DriftCorrector } from './drift';
import { PlaybackHold } from './hold';
import { Queue } from './queue';
import style from './style.css?inline';
import settingHTML from './templates/setting.html?raw';
import {
  getDefaultProfile,
  type Permission,
  type Profile,
  type VideoData,
} from './types';
import { createGuestPopup } from './ui/guest';
import { createHostPopup } from './ui/host';
import { createSettingPopup } from './ui/setting';

import type { RendererContext } from '@/types/contexts';
import type { MusicPlayer } from '@/types/music-player';
import type { AppElement } from '@/types/queue';
import type { VideoDataChanged } from '@/types/video-data-changed';
import type { DataConnection } from 'peerjs';

type RawAccountData = {
  accountName: {
    runs: { text: string }[];
  };
  accountPhoto: {
    thumbnails: { url: string; width: number; height: number }[];
  };
  settingsEndpoint: unknown;
  manageAccountTitle: unknown;
  trackingParams: string;
  channelHandle: {
    runs: { text: string }[];
  };
};

// Max drift (seconds) between host and guest before the guest seeks
const DRIFT_THRESHOLD = 1.5;
// Min time (ms) between corrective seeks, so the player can rebuffer
const SEEK_COOLDOWN = 4_000;
// Backoff (ms) between full queue resyncs when the guest detects desync
const RESYNC_BACKOFF_MIN = 5_000;
const RESYNC_BACKOFF_MAX = 60_000;
// Max time (ms) the host waits for every guest to load a new song before
// starting it anyway
const TRANSITION_TIMEOUT = 8_000;
// Max time (ms) a guest stays paused waiting for the host to start the song
const GUEST_HOLD_TIMEOUT = 12_000;
// Min time (ms) between song switches caused by periodic syncs, so a song
// that is still loading isn't restarted over and over
const INDEX_SYNC_COOLDOWN = 5_000;
// Once the host and at least one guest are ready, how long (ms) the host still
// waits for the others before starting anyway
const STRAGGLER_GRACE = 3_000;
// Min time (ms) between progress reports caused by dragging the slider
const SLIDER_THROTTLE = 300;
// While paused nothing moves, so progress only goes out every N-th second
const PAUSED_PROGRESS_EVERY = 3;
// A guest whose song ended while the host has less than this (seconds) left
// just finished first, and waits for the host's song change
const ENDED_EARLY_GRACE = 5;

const PLAYER_ENDED = 0;

const logError = (err: unknown) => console.error('Music Together:', err);

const createTransitionId = () =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * Runs tasks one after another. Events must be applied in the order they were
 * received, otherwise slow ones (e.g. fetching song data) get overtaken.
 */
const createSerialRunner = () => {
  let tail: Promise<void> = Promise.resolve();
  return (task: () => Promise<void> | void) => {
    tail = tail
      .then(task)
      .catch((err) =>
        console.error('Music Together: failed to process event', err),
      );
    return tail;
  };
};

export default createPlugin<
  unknown,
  unknown,
  {
    connection?: Connection;
    ipc?: RendererContext<never>['ipc'];
    api: AppElement | null;
    queue?: Queue;
    playerApi?: MusicPlayer;
    hold: PlaybackHold;
    drift: DriftCorrector;
    // extra ICE (STUN/TURN) servers from the plugin config
    iceServers: RTCIceServer[];
    // what the host last sent as a full queue, to skip identical resends
    lastQueueSignature?: string;
    progressTicks: number;
    sendProgress: () => void;
    showPrompt: (title: string, label: string) => Promise<string>;
    popups: {
      host: ReturnType<typeof createHostPopup>;
      guest: ReturnType<typeof createGuestPopup>;
      setting: ReturnType<typeof createSettingPopup>;
    };
    elements: {
      setting: HTMLElement;
      icon: SVGElement;
      spinner: HTMLElement;
    };
    stateInterval?: number;
    updateNext: boolean;
    ignoreChange: boolean;
    lastHostState?: number;
    rollbackInjector?: () => void;
    me?: Omit<Profile, 'id'>;
    // users in the session
    profiles: Record<string, Profile>;
    // everyone seen this session, so songs of users who left keep their owner
    knownProfiles: Record<string, Profile>;
    permission: Permission;
    videoChangeListener: (
      event: CustomEvent<VideoDataChanged>,
    ) => Promise<void>;
    videoStateChangeListener: () => Promise<void>;
    onHost: () => Promise<boolean>;
    onJoin: () => Promise<boolean>;
    onStop: () => void;
    putProfile: (id: string, profile?: Profile) => void;
    showSpinner: () => void;
    hideSpinner: () => void;
    initMyProfile: () => void;
  }
>({
  name: () => t('plugins.music-together.name'),
  description: () => t('plugins.music-together.description'),
  restartNeeded: false,
  addedVersion: '3.2.X',
  config: {
    enabled: false,
  },
  stylesheets: [style],
  backend({ ipc }) {
    ipc.handle('music-together:prompt', async (title: string, label: string) =>
      prompt({
        title,
        label,
        type: 'input',
        ...promptOptions(),
      }),
    );
  },
  renderer: {
    updateNext: false,
    ignoreChange: false,
    permission: 'playlist',
    popups: {} as {
      host: ReturnType<typeof createHostPopup>;
      guest: ReturnType<typeof createGuestPopup>;
      setting: ReturnType<typeof createSettingPopup>;
    },
    elements: {} as {
      setting: HTMLElement;
      icon: SVGElement;
      spinner: HTMLElement;
    },
    profiles: {},
    knownProfiles: {},
    hold: new PlaybackHold(),
    drift: new DriftCorrector(),
    iceServers: [],
    progressTicks: 0,
    showPrompt: () => Promise.resolve(''),
    api: null,

    /* events */
    async videoChangeListener(event: CustomEvent<VideoDataChanged>) {
      // the queue is mid-change, the transition itself keeps everyone in sync
      if (this.hold.active) return;

      if (event.detail.name === 'dataloaded' || this.updateNext) {
        if (this.connection?.mode === 'host') {
          const videoList = this.queue?.getSnapshot() ?? [];

          this.queue?.setVideoList(videoList, false);
          this.queue?.syncQueueOwner();

          // guests only need the queue if it differs from what they have
          const signature = videoList
            .map((it) => `${it.videoId}:${it.ownerId}`)
            .join(',');
          if (signature !== this.lastQueueSignature) {
            this.lastQueueSignature = signature;
            await this.connection.broadcast('SYNC_QUEUE', {
              videoList,
            });
          }

          this.updateNext = event.detail.name === 'dataloaded';
        }
      }
    },

    sendProgress() {
      if (this.connection?.mode !== 'host') return;
      if (this.connection.getConnections().length === 0) return;
      // mid song change, the queue position isn't meaningful yet
      if (this.hold.active) return;

      this.connection
        .broadcast('SYNC_PROGRESS', {
          progress: this.playerApi?.getCurrentTime(),
          state: this.playerApi?.getPlayerState(),
          index: this.queue?.selectedIndex ?? 0,
          videoId: this.playerApi?.getVideoData()?.video_id,
          queueHash: this.queue?.queueHash,
        })
        .catch(logError);
    },

    async videoStateChangeListener() {
      // pause right away if a song starts while waiting for everyone
      this.hold.tick();

      if (this.connection?.mode === 'host') {
        // tell guests about play, pause and seeks now, not on the next tick
        const state = this.playerApi?.getPlayerState();
        if (state === 1 || state === 2) this.sendProgress();
        return;
      }

      if (this.connection?.mode !== 'guest') return;
      if (this.hold.active) return;
      if (this.ignoreChange) return;
      if (this.permission !== 'all') return;

      const state = this.playerApi?.getPlayerState();
      if (state !== 1 && state !== 2) return;
      // the host already has this state (usually we just applied it from them)
      if (state === this.lastHostState) return;

      this.lastHostState = state;
      await this.connection.broadcast('SYNC_PROGRESS', { state });
    },

    /* connection */
    async onHost() {
      this.connection = new Connection(this.iceServers);
      const wait = await this.connection.waitForReady().catch(() => null);
      if (!wait) {
        this.connection.disconnect();
        this.connection = undefined;
        return false;
      }

      if (!this.me) this.me = getDefaultProfile(this.connection.id);

      this.lastQueueSignature = undefined;
      this.profiles = {};
      this.knownProfiles = {};
      this.putProfile(this.connection.id, {
        id: this.connection.id,
        ...this.me,
      });

      this.queue?.setOwner({
        id: this.connection.id,
        ...this.me,
      });
      const rawItems =
        this.queue?.flatItems?.map(
          (it) =>
            ({
              videoId: it!.videoId,
              ownerId: this.connection!.id,
            }) satisfies VideoData,
        ) ?? [];
      this.queue?.setVideoList(rawItems, false);
      this.queue?.syncQueueOwner();
      this.queue?.watchQueueOwner();
      this.queue?.initQueue();
      this.queue?.injection();

      /*
       * Song changes run as transitions: everyone pauses and loads the new
       * song, guests report TRANSITION_READY, and once all of them are ready
       * (or TRANSITION_TIMEOUT passes) the host sends TRANSITION_GO and
       * everyone starts it together.
       */
      type Transition = {
        id: string;
        videoId: string;
        pending: Set<string>;
        total: number;
        hostReady: boolean;
        graceTimer?: number;
      };
      let transition: Transition | undefined;

      const guestPeers = () =>
        this.connection
          ?.getConnections()
          .filter((conn) => conn.open)
          .map((conn) => conn.peer) ?? [];

      const finishTransition = async () => {
        const finished = transition;
        transition = undefined;
        clearTimeout(finished?.graceTimer);
        // after a timeout we may still be on the old song, whose position
        // would make guests seek the new one to the wrong spot (or its end)
        const onTarget =
          !finished ||
          !!this.queue?.isSameSong(
            finished.videoId,
            this.playerApi?.getVideoData()?.video_id,
          );
        // guests may be waiting even if the change never got a target song
        await this.connection?.broadcast('TRANSITION_GO', {
          transitionId: finished?.id,
          progress: onTarget ? (this.playerApi?.getCurrentTime() ?? 0) : 0,
        });
        // a newer song change may have started while sending, it owns the hold
        if (!transition) this.hold.release(true);
      };

      /** Release guests that paused for a change that turned out to be a no-op. */
      const releaseWaitingGuests = async () => {
        if (transition) return; // its GO is coming anyway
        // we paused for a change that isn't happening, don't wait for the
        // hold to time out
        if (this.hold.active) {
          await finishTransition();
          return;
        }
        await this.connection?.broadcast('TRANSITION_GO', {
          progress: this.playerApi?.getCurrentTime() ?? 0,
        });
      };

      const checkTransition = (current: Transition) => {
        if (transition !== current || !current.hostReady) return;

        if (current.pending.size === 0) {
          finishTransition().catch(logError);
        } else if (
          current.pending.size < current.total &&
          current.graceTimer === undefined
        ) {
          // someone is ready, don't let a slow guest hold everybody back
          current.graceTimer = window.setTimeout(() => {
            if (transition === current) finishTransition().catch(logError);
          }, STRAGGLER_GRACE);
        }
      };

      /** Pause until the upcoming song change has been applied everywhere. */
      const holdForChange = () => {
        if (guestPeers().length === 0) return;
        this.hold.start(TRANSITION_TIMEOUT, () => {
          finishTransition().catch(logError);
        });
      };

      const changeSong = async (index: number, videoId?: string) => {
        if (!this.queue) return;

        const target = this.queue.resolveIndex(index, videoId);
        if (target < 0) {
          console.warn('Music Together: song to play is not in the queue', {
            index,
            videoId,
          });
          await releaseWaitingGuests();
          return;
        }
        const targetId = this.queue.videoIds[target];

        const peers = guestPeers();
        if (peers.length === 0) {
          this.queue.setIndex(target);
          return;
        }

        // already switching to this song (e.g. several users asked for it)
        if (transition?.videoId === targetId) return;
        if (
          !transition &&
          !this.hold.active &&
          this.queue.selectedIndex === target &&
          this.queue.isSameSong(
            targetId,
            this.playerApi?.getVideoData()?.video_id,
          )
        ) {
          await releaseWaitingGuests();
          return;
        }

        const current: Transition = {
          id: createTransitionId(),
          videoId: targetId,
          pending: new Set(peers),
          total: peers.length,
          hostReady: false,
        };
        transition = current;
        this.hold.start(TRANSITION_TIMEOUT, () => {
          finishTransition().catch(logError);
        });

        this.queue.setIndex(target);
        await this.connection?.broadcast('SET_INDEX', {
          index: target,
          videoId: targetId,
          transitionId: current.id,
        });

        this.hold.expect(targetId, () => {
          current.hostReady = true;
          checkTransition(current);
        });
      };

      this.connection.onConnections((connection) => {
        if (!connection) {
          this.api?.handleAddToToastAction?.(
            createAddToToastAction(
              t('plugins.music-together.toast.disconnected'),
            ),
          );
          this.onStop();
          return;
        }

        if (!connection.open) {
          // don't keep waiting for someone who left
          if (transition?.pending.delete(connection.peer)) {
            checkTransition(transition);
          }

          // the guest already came back on a new connection, the old one only
          // now noticed it was lost
          if (guestPeers().includes(connection.peer)) return;

          this.api?.handleAddToToastAction?.(
            createAddToToastAction(
              t('plugins.music-together.toast.user-disconnected', {
                name: this.profiles[connection.peer]?.name,
              }),
            ),
          );
          this.putProfile(connection.peer, undefined);
        }
      });

      const listener = async (
        event: ConnectionEventUnion,
        conn?: DataConnection | null,
      ) => {
        switch (event.type) {
          case 'CLEAR_QUEUE': {
            if (conn && this.permission === 'host-only') {
              await this.connection?.broadcast('SYNC_QUEUE', {
                videoList: this.queue?.getSnapshot() ?? [],
              });
              return;
            }

            // the queue is being replaced, a new song follows shortly
            holdForChange();
            this.queue?.clear();
            await this.connection?.broadcast('CLEAR_QUEUE', null);
            break;
          }
          case 'SET_INDEX': {
            await changeSong(event.payload.index, event.payload.videoId);
            break;
          }
          case 'TRANSITION_READY': {
            if (conn && transition?.id === event.payload.transitionId) {
              transition.pending.delete(conn.peer);
              checkTransition(transition);
            }
            break;
          }
          case 'ADD_SONGS': {
            if (conn && this.permission === 'host-only') {
              await this.connection?.broadcast('SYNC_QUEUE', {
                videoList: this.queue?.getSnapshot() ?? [],
              });
              return;
            }

            const videoList: VideoData[] = event.payload.videoList.map(
              (it) => ({
                ...it,
                ownerId: it.ownerId ?? conn?.peer ?? this.connection!.id,
              }),
            );

            const afterevent = event.after?.at(0);
            const playsSong = afterevent?.type === 'SET_INDEX';
            if (playsSong) {
              holdForChange();
              // handled here, don't let the generic "after" handling run it again
              event.after = undefined;
            }

            // guests fetch the songs while we do, instead of after we're done
            const [added] = await Promise.all([
              this.queue?.addVideos(
                videoList,
                event.payload.index,
                event.payload.replace,
              ),
              this.connection?.broadcast('ADD_SONGS', {
                ...event.payload,
                videoList,
              }),
            ]);
            // guests were told about songs we couldn't add, set them straight
            if (added === false) {
              await this.connection?.broadcast('SYNC_QUEUE', {
                videoList: this.queue?.getSnapshot() ?? [],
              });
            }

            if (playsSong) {
              await changeSong(
                afterevent.payload.index,
                afterevent.payload.videoId,
              );
            }

            break;
          }
          case 'REMOVE_SONG': {
            if (conn && this.permission === 'host-only') {
              await this.connection?.broadcast('SYNC_QUEUE', {
                videoList: this.queue?.getSnapshot() ?? [],
              });
              return;
            }

            this.queue?.removeVideo(event.payload.index, event.payload.videoId);
            await this.connection?.broadcast('REMOVE_SONG', event.payload);
            break;
          }
          case 'MOVE_SONG': {
            if (conn && this.permission === 'host-only') {
              await this.connection?.broadcast('SYNC_QUEUE', {
                videoList: this.queue?.getSnapshot() ?? [],
              });
              return;
            }

            this.queue?.moveItem(
              event.payload.fromIndex,
              event.payload.toIndex,
              event.payload.videoId,
            );
            await this.connection?.broadcast('MOVE_SONG', event.payload);
            break;
          }
          case 'IDENTIFY': {
            if (!event.payload || !conn) {
              console.warn(
                'Music Together [Host]: Received "IDENTIFY" event without payload or connection',
              );
              break;
            }

            this.api?.handleAddToToastAction?.(
              createAddToToastAction(
                t('plugins.music-together.toast.user-connected', {
                  name: event.payload.profile.name,
                }),
              ),
            );
            this.putProfile(conn.peer, event.payload.profile);
            break;
          }
          case 'SYNC_PROFILE': {
            await this.connection?.broadcast('SYNC_PROFILE', {
              profiles: this.profiles,
            });

            break;
          }
          case 'PERMISSION': {
            await this.connection?.broadcast('PERMISSION', this.permission);
            this.popups.guest.setPermission(this.permission);
            this.popups.host.setPermission(this.permission);
            this.popups.setting.setPermission(this.permission);
            break;
          }
          case 'SYNC_QUEUE': {
            const videoList = this.queue?.getSnapshot() ?? [];
            this.queue?.setVideoList(videoList, false);
            await this.connection?.broadcast('SYNC_QUEUE', { videoList });
            this.lastQueueSignature = videoList
              .map((it) => `${it.videoId}:${it.ownerId}`)
              .join(',');
            break;
          }
          case 'SYNC_PROGRESS': {
            let permissionLevel = 0;
            if (this.permission === 'all') permissionLevel = 2;
            if (this.permission === 'playlist') permissionLevel = 1;
            if (this.permission === 'host-only') permissionLevel = 0;
            if (!conn) permissionLevel = 3;

            // play/pause/seek from guests would fight the transition's pause
            if (permissionLevel >= 2 && !this.hold.active) {
              if (typeof event.payload?.progress === 'number') {
                const currentTime = this.playerApi?.getCurrentTime() ?? 0;
                if (Math.abs(event.payload.progress - currentTime) > 3)
                  this.playerApi?.seekTo(event.payload.progress);
              }
              if (this.playerApi?.getPlayerState() !== event.payload?.state) {
                if (event.payload?.state === 2) this.playerApi?.pauseVideo();
                if (event.payload?.state === 1) this.playerApi?.playVideo();
              }
            }
            if (
              permissionLevel >= 1 &&
              typeof event.payload?.index === 'number' &&
              event.payload.index >= 0
            ) {
              // someone picked a song in the queue (or the song ended)
              await changeSong(
                event.payload.index,
                event.payload.videoId ??
                  (conn
                    ? undefined
                    : this.queue?.videoIds[event.payload.index]),
              );
            }

            break;
          }
          case 'CONNECTION_CLOSED': {
            this.queue?.off(queueListener);
            break;
          }
          default: {
            console.warn('Music Together [Host]: Unknown Event', event);
            break;
          }
        }

        if (event.after) {
          const now = event.after.shift();
          if (now) {
            now.after = event.after;
            await listener(now, conn);
          }
        }
      };
      const run = createSerialRunner();
      const queueListener = (event: ConnectionEventUnion) =>
        run(() => listener(event));
      this.connection.on((event, conn) => run(() => listener(event, conn)));
      this.queue?.on(queueListener);

      return true;
    },

    async onJoin() {
      this.connection = new Connection(this.iceServers);
      const wait = await this.connection.waitForReady().catch(() => null);
      if (!wait) {
        this.connection.disconnect();
        this.connection = undefined;
        return false;
      }

      this.profiles = {};
      this.knownProfiles = {};

      // a peer left behind would look like a running session (it even
      // reports itself as host once it's open)
      const abandon = () => {
        this.connection?.disconnect();
        this.connection = undefined;
        return false;
      };

      const id = await this.showPrompt(
        t('plugins.music-together.name'),
        t('plugins.music-together.dialog.enter-host'),
      );
      if (typeof id !== 'string' || !id.trim()) return abandon();

      const connection = await this.connection
        .connect(id.trim())
        .catch(() => false);
      if (!connection) return abandon();
      this.connection.onConnections((connection) => {
        if (!connection?.open) {
          this.api?.handleAddToToastAction?.(
            createAddToToastAction(
              t('plugins.music-together.toast.disconnected'),
            ),
          );
          this.onStop();
        }
      });
      this.connection.onRejoin((state) => {
        if (state === 'rejoining') {
          this.api?.handleAddToToastAction?.(
            createAddToToastAction(
              t('plugins.music-together.toast.reconnecting'),
            ),
          );
          return;
        }

        this.api?.handleAddToToastAction?.(
          createAddToToastAction(t('plugins.music-together.toast.reconnected')),
        );
        // whatever the host was doing, we missed it
        transition = undefined;
        this.hold.release(false);
        this.drift.reset();
        handshake().catch(logError);
      });

      let resolveIgnore: number | null = null;
      let lastSeekAt = 0;
      let hashMismatches = 0;
      let resyncAllowedAt = 0;
      let resyncBackoff = RESYNC_BACKOFF_MIN;
      let lastIndexSyncAt = 0;
      this.lastHostState = undefined;

      // song change the host asked for, see the host's transition comment
      type GuestTransition = {
        id: string;
        index: number;
        videoId: string;
        requestedQueue: boolean;
      };
      let transition: GuestTransition | undefined;

      /** Stay paused until the host says everyone is ready. */
      const holdForHost = () => {
        this.drift.reset();
        this.hold.start(GUEST_HOLD_TIMEOUT, () => {
          console.warn('Music Together: host never started the song, playing');
          transition = undefined;
          this.hold.release(true);
        });
      };

      const applyTransition = async () => {
        const current = transition;
        if (!current || !this.queue) return;

        const index = this.queue.resolveIndex(current.index, current.videoId);
        if (index < 0) {
          // our queue is missing the song, get the host's (retried on SYNC_QUEUE)
          if (!current.requestedQueue) {
            current.requestedQueue = true;
            await this.connection?.broadcast('SYNC_QUEUE', undefined);
          }
          return;
        }

        if (
          this.queue.selectedIndex !== index ||
          !this.queue.isSameSong(
            current.videoId,
            this.playerApi?.getVideoData()?.video_id,
          )
        ) {
          this.queue.setIndex(index);
        }
        this.hold.expect(current.videoId, () => {
          if (transition !== current) return;
          this.connection
            ?.broadcast('TRANSITION_READY', { transitionId: current.id })
            .catch(logError);
        });
      };

      // we started a song change, pause until the host has synced everyone
      const holdForOwnChange = () => {
        if (this.permission !== 'host-only') holdForHost();
      };

      const queueListener = async (event: ConnectionEventUnion) => {
        this.ignoreChange = true;
        switch (event.type) {
          case 'CLEAR_QUEUE': {
            holdForOwnChange();
            await this.connection?.broadcast('CLEAR_QUEUE', null);
            break;
          }
          case 'SET_INDEX': {
            await this.connection?.broadcast('SET_INDEX', {
              index: event.payload.index,
            });
            break;
          }
          case 'ADD_SONGS': {
            if (event.after?.at(0)?.type === 'SET_INDEX') holdForOwnChange();
            await this.connection?.broadcast(
              'ADD_SONGS',
              {
                ...event.payload,
                videoList: event.payload.videoList.map((it) => ({
                  ...it,
                  ownerId: it.ownerId ?? this.connection!.id,
                })),
              },
              event.after,
            );
            break;
          }
          case 'REMOVE_SONG': {
            await this.connection?.broadcast('REMOVE_SONG', event.payload);
            break;
          }
          case 'MOVE_SONG': {
            await this.connection?.broadcast('MOVE_SONG', event.payload);
            break;
          }
          case 'SYNC_PROGRESS': {
            const index = event.payload?.index;
            if (typeof index === 'number') {
              // the song ended and YouTube Music moved on by itself; the host
              // does the same, so asking for it too could skip a song. With
              // gapless playback the player is already on the next song by
              // then, so its state alone can't tell
              if (
                event.payload?.autoplay ||
                this.playerApi?.getPlayerState() === PLAYER_ENDED
              )
                break;

              if (this.permission === 'host-only') {
                await this.connection?.broadcast('SYNC_QUEUE', undefined);
                break;
              }

              holdForOwnChange();
              await this.connection?.broadcast('SYNC_PROGRESS', {
                index,
                // positions can differ between users, the id can't
                videoId: event.payload?.videoId ?? this.queue?.videoIds[index],
              });
              break;
            }

            if (this.permission === 'host-only')
              await this.connection?.broadcast('SYNC_QUEUE', undefined);
            else
              await this.connection?.broadcast('SYNC_PROGRESS', event.payload);
            break;
          }
        }

        if (typeof resolveIgnore === 'number') clearTimeout(resolveIgnore);
        resolveIgnore = window.setTimeout(() => {
          this.ignoreChange = false;
        }, 16); // wait 1 frame
      };
      const listener = async (
        event: ConnectionEventUnion,
        receivedAt = performance.now(),
      ) => {
        this.ignoreChange = true;
        switch (event.type) {
          case 'CLEAR_QUEUE': {
            // the queue is being replaced, a new song follows shortly
            holdForHost();
            this.queue?.clear();
            break;
          }
          case 'SET_INDEX': {
            const { index, videoId, transitionId } = event.payload;
            if (transitionId && videoId) {
              transition = {
                id: transitionId,
                index,
                videoId,
                requestedQueue: false,
              };
              holdForHost();
              await applyTransition();
            } else {
              // host on an older version
              this.queue?.setIndex(index);
            }
            break;
          }
          case 'TRANSITION_GO': {
            transition = undefined;
            if (!this.hold.active) break;
            this.hold.release(false);
            this.drift.reset();

            // start where the host is, accounting for the time it took to get here
            const delayMs =
              (this.connection?.latency ?? 0) + performance.now() - receivedAt;
            const delaySeconds = delayMs / 1000;
            const target = event.payload.progress + delaySeconds;
            const currentTime = this.playerApi?.getCurrentTime() ?? 0;
            if (Math.abs(target - currentTime) > 0.5) {
              this.playerApi?.seekTo(target);
            }
            lastSeekAt = performance.now();
            this.lastHostState = 1;
            this.playerApi?.playVideo();
            break;
          }
          case 'ADD_SONGS': {
            const videoList: VideoData[] = event.payload.videoList.map(
              (it) => ({
                ...it,
                ownerId: it.ownerId ?? this.connection!.id,
              }),
            );

            await this.queue?.addVideos(
              videoList,
              event.payload.index,
              event.payload.replace,
            );

            const afterevent = event.after?.at(0);
            if (afterevent?.type === 'SET_INDEX') {
              this.queue?.setIndex(afterevent.payload.index);
            }

            break;
          }
          case 'REMOVE_SONG': {
            this.queue?.removeVideo(event.payload.index, event.payload.videoId);
            break;
          }
          case 'MOVE_SONG': {
            this.queue?.moveItem(
              event.payload.fromIndex,
              event.payload.toIndex,
              event.payload.videoId,
            );
            break;
          }
          case 'IDENTIFY': {
            console.warn(
              'Music Together [Guest]: Received "IDENTIFY" event from guest',
            );
            break;
          }
          case 'SYNC_QUEUE': {
            if (Array.isArray(event.payload?.videoList)) {
              await this.queue?.setVideoList(event.payload.videoList);
              // the song we're switching to may only now be in our queue
              if (transition) await applyTransition();
            }
            break;
          }
          case 'SYNC_PROFILE': {
            if (!event.payload) {
              console.warn(
                'Music Together [Guest]: Received "SYNC_PROFILE" event without payload',
              );
              break;
            }

            Object.entries(event.payload.profiles).forEach(([id, profile]) => {
              this.putProfile(id, profile);
            });
            break;
          }
          case 'SYNC_PROGRESS': {
            const payload = event.payload;
            if (!payload) break;
            // mid song change, the transition decides what plays and when
            if (this.hold.active) break;

            // Self-heal: if our queue differs from the host's, ask for a full copy
            if (typeof payload.queueHash === 'string' && this.queue) {
              if (this.queue.queueHash === payload.queueHash) {
                hashMismatches = 0;
                resyncBackoff = RESYNC_BACKOFF_MIN;
              } else if (
                ++hashMismatches >= 2 &&
                performance.now() >= resyncAllowedAt
              ) {
                console.warn('Music Together: queue out of sync, resyncing');
                hashMismatches = 0;
                resyncAllowedAt = performance.now() + resyncBackoff;
                resyncBackoff = Math.min(resyncBackoff * 2, RESYNC_BACKOFF_MAX);
                await this.connection?.broadcast('SYNC_QUEUE', undefined);
              }
            }

            // Catch up if we're on a different song than the host. Match by video
            // id, since the same position can hold a different song for us, and
            // leave a song that is still loading alone instead of restarting it.
            let indexChanged = false;
            const playingId = this.playerApi?.getVideoData()?.video_id;
            if (
              typeof payload.index === 'number' &&
              this.queue &&
              (payload.videoId
                ? !this.queue.isSameSong(payload.videoId, playingId)
                : this.queue.selectedIndex !== payload.index) &&
              performance.now() - lastIndexSyncAt > INDEX_SYNC_COOLDOWN
            ) {
              const index = this.queue.resolveIndex(
                payload.index,
                payload.videoId,
              );
              if (index >= 0) {
                lastIndexSyncAt = performance.now();
                this.queue.setIndex(index);
                indexChanged = true;
              }
            }

            if (typeof payload.state === 'number') {
              this.lastHostState = payload.state;
            }
            this.queue?.showPlayer();

            const sameVideo =
              !payload.videoId ||
              !!this.queue?.isSameSong(
                payload.videoId,
                this.playerApi?.getVideoData()?.video_id,
              );
            // We finished the song a moment before the host, whose song change
            // follows shortly. Playing now would restart the song from the top.
            const endedEarly =
              this.playerApi?.getPlayerState() === PLAYER_ENDED &&
              !indexChanged &&
              sameVideo &&
              typeof payload.progress === 'number' &&
              (this.playerApi?.getDuration() ?? 0) - payload.progress <
                ENDED_EARLY_GRACE;

            if (
              !endedEarly &&
              this.playerApi?.getPlayerState() !== payload.state
            ) {
              if (payload.state === 2) this.playerApi?.pauseVideo();
              if (payload.state === 1) this.playerApi?.playVideo();
            }

            // Only correct drift once we are on the same song and not buffering
            if (
              typeof payload.progress === 'number' &&
              !indexChanged &&
              !endedEarly &&
              sameVideo &&
              this.playerApi?.getPlayerState() !== 3
            ) {
              let target = payload.progress;
              if (payload.state === 1) {
                // account for network delay and time spent waiting in the queue
                const delay =
                  (this.connection?.latency ?? 0) +
                  (performance.now() - receivedAt);
                target += delay / 1000;
              }

              const currentTime = this.playerApi?.getCurrentTime() ?? 0;
              const drift = target - currentTime;
              const now = performance.now();
              if (
                Math.abs(drift) > DRIFT_THRESHOLD &&
                now - lastSeekAt > SEEK_COOLDOWN
              ) {
                lastSeekAt = now;
                this.drift.reset();
                this.playerApi?.seekTo(target);
              } else if (payload.state === 1) {
                // small drift: play a little faster or slower instead of seeking
                this.drift.update(drift);
              } else {
                this.drift.reset();
              }
            } else {
              this.drift.reset();
            }
            break;
          }
          case 'PERMISSION': {
            if (!event.payload) {
              console.warn(
                'Music Together [Guest]: Received "PERMISSION" event without payload',
              );
              break;
            }

            this.permission = event.payload;
            this.popups.guest.setPermission(this.permission);
            this.popups.host.setPermission(this.permission);
            this.popups.setting.setPermission(this.permission);

            const permissionLabel = t(
              `plugins.music-together.menu.permission.${this.permission}`,
            );

            this.api?.handleAddToToastAction?.(
              createAddToToastAction(
                t('plugins.music-together.toast.permission-changed', {
                  permission: permissionLabel,
                }),
              ),
            );
            break;
          }
          case 'CONNECTION_CLOSED': {
            this.queue?.off(queueListener);
            break;
          }
          default: {
            console.warn('Music Together [Guest]: Unknown Event', event);
            break;
          }
        }

        if (typeof resolveIgnore === 'number') clearTimeout(resolveIgnore);
        resolveIgnore = window.setTimeout(() => {
          this.ignoreChange = false;
        }, 16); // wait 1 frame
      };

      const run = createSerialRunner();
      let latestProgress = 0;
      this.connection.on((event) => {
        if (event.type !== 'SYNC_PROGRESS') return run(() => listener(event));

        // Progress updates are full snapshots, skip any that are already stale
        const seq = ++latestProgress;
        const receivedAt = performance.now();
        return run(async () => {
          if (seq === latestProgress) await listener(event, receivedAt);
        });
      });
      this.queue?.on(queueListener);

      if (!this.me) this.me = getDefaultProfile(this.connection.id);
      this.queue?.injection();
      this.queue?.setOwner({
        id: this.connection.id,
        ...this.me,
      });

      /** Introduces us to the host and asks for everything we need to follow. */
      const handshake = async () => {
        const connection = this.connection;
        const me = this.me;
        if (!connection || !me) return;

        await Promise.all([
          connection.broadcast('IDENTIFY', {
            profile: {
              id: connection.id,
              handleId: me.handleId,
              name: me.name,
              thumbnail: me.thumbnail,
            },
          }),
          connection.broadcast('SYNC_PROFILE', undefined),
          connection.broadcast('PERMISSION', undefined),
          connection.broadcast('SYNC_QUEUE', undefined),
        ]);
      };

      // only the song's progress bar: the volume and speed sliders use the same
      // element, and their values would be sent to the host as seek positions
      const progress = Array.from(
        document.querySelectorAll<
          HTMLElement & {
            _update: (...args: unknown[]) => void;
          }
        >('ytmusic-player-bar #progress-bar tp-yt-paper-progress'),
      );
      // Dragging the slider updates it many times a second; report the first
      // position right away, then at most every SLIDER_THROTTLE ms, ending on
      // the last position
      let lastSliderSentAt = 0;
      let sliderTimer: number | undefined;
      let sliderProgress: number | undefined;
      const sendSliderProgress = () => {
        sliderTimer = undefined;
        if (sliderProgress === undefined) return;
        const progress = sliderProgress;
        sliderProgress = undefined;
        lastSliderSentAt = performance.now();
        this.connection
          ?.broadcast('SYNC_PROGRESS', {
            progress,
            state: this.playerApi?.getPlayerState(),
          })
          .catch(logError);
      };

      const rollbackList = progress.map((progress) => {
        const original = progress._update;
        progress._update = (...args) => {
          const now = args[0];

          if (
            this.permission === 'all' &&
            !this.hold.active &&
            typeof now === 'number'
          ) {
            const currentTime = this.playerApi?.getCurrentTime() ?? 0;
            if (Math.abs(now - currentTime) > 3) {
              sliderProgress = now;
              const wait =
                SLIDER_THROTTLE - (performance.now() - lastSliderSentAt);
              if (wait <= 0) sendSliderProgress();
              else if (sliderTimer === undefined)
                sliderTimer = window.setTimeout(sendSliderProgress, wait);
            }
          }

          original.call(progress, ...args);
        };

        return () => {
          progress._update = original;
        };
      });
      this.rollbackInjector = () => {
        rollbackList.forEach((rollback) => rollback());
        clearTimeout(sliderTimer);
        sliderTimer = undefined;
      };

      // whatever was playing before joining must not keep going out loud
      // until the host's first progress update says what to play
      this.playerApi?.pauseVideo();

      this.queue?.clear();
      this.queue?.syncQueueOwner();
      this.queue?.watchQueueOwner();
      this.queue?.initQueue();

      // messages arrive in the order they were sent, so one go is enough
      await handshake();

      return true;
    },

    onStop() {
      // don't leave the player paused mid song change
      this.hold.release(true);
      this.drift.reset();
      if (this.connection?.mode !== 'disconnected') {
        this.connection?.disconnect();
      }
      this.queue?.rollbackInjection();
      this.queue?.removeQueueOwner();
      if (this.rollbackInjector) {
        this.rollbackInjector();
        this.rollbackInjector = undefined;
      }

      this.profiles = {};
      this.knownProfiles = {};
      // popups are missing if the plugin couldn't set up its button
      this.popups.host?.setUsers([]);
      this.popups.guest?.setUsers([]);

      this.popups.host?.dismiss();
      this.popups.guest?.dismiss();
      this.popups.setting?.dismiss();
    },

    /* methods */
    putProfile(id: string, profile?: Profile) {
      if (profile === undefined) {
        delete this.profiles[id];
      } else {
        this.profiles[id] = profile;
        this.knownProfiles[id] = profile;
      }

      this.popups.host.setUsers(Object.values(this.profiles));
      this.popups.guest.setUsers(Object.values(this.profiles));
      // labels may have been waiting for this profile
      if (profile && this.connection) this.queue?.syncQueueOwner();
    },

    showSpinner() {
      this.elements.icon.style.setProperty('display', 'none');
      this.elements.spinner.removeAttribute('hidden');
      this.elements.spinner.setAttribute('active', '');
    },

    hideSpinner() {
      this.elements.icon.style.removeProperty('display');
      this.elements.spinner.removeAttribute('active');
      this.elements.spinner.setAttribute('hidden', '');
    },

    async initMyProfile() {
      const accountButton = await waitForElement<HTMLElement>(
        '#right-content > ytmusic-settings-button *:where(tp-yt-paper-icon-button,yt-icon-button,.ytmusic-settings-button)',
        {
          maxRetry: 10000,
        },
      );

      accountButton?.click();
      setTimeout(async () => {
        const renderer = await waitForElement<HTMLElement & { data: unknown }>(
          'ytd-active-account-header-renderer',
          {
            maxRetry: 10000,
          },
        );
        if (!accountButton || !renderer) {
          console.warn('Music Together: Cannot find account');
          this.me = getDefaultProfile(this.connection?.id ?? '');
          return;
        }

        // not every account has a handle (or a photo)
        const accountData = renderer.data as Partial<RawAccountData>;
        const name = accountData.accountName?.runs?.[0]?.text;
        if (!name) {
          console.warn('Music Together: Cannot read account');
          this.me = getDefaultProfile(this.connection?.id ?? '');
          accountButton.click(); // close menu
          return;
        }
        const fallback = getDefaultProfile(this.connection?.id ?? '');
        this.me = {
          handleId: accountData.channelHandle?.runs?.[0]?.text ?? name,
          name,
          thumbnail:
            accountData.accountPhoto?.thumbnails?.[0]?.url ??
            fallback.thumbnail,
        };

        if (this.me.thumbnail) {
          this.popups.host.setProfile(this.me.thumbnail);
          this.popups.guest.setProfile(this.me.thumbnail);
          this.popups.setting.setProfile(this.me.thumbnail);
        }
        accountButton?.click(); // close menu
      }, 0);
    },
    /* hooks */

    start({ ipc, getConfig }) {
      this.ipc = ipc;

      // optional extra STUN/TURN servers, e.g. a private TURN server:
      // "iceServers": [{ "urls": "turn:host:3478", "username": "", "credential": "" }]
      Promise.resolve(getConfig())
        .then((config) => {
          const servers = (config as { iceServers?: unknown }).iceServers;
          if (Array.isArray(servers))
            this.iceServers = servers as RTCIceServer[];
        })
        .catch(() => undefined); // defaults are fine
      this.showPrompt = (title: string, label: string) =>
        ipc.invoke('music-together:prompt', title, label) as Promise<string>;
      this.api = document.querySelector<AppElement>('ytmusic-app');

      /* setup */
      document
        .querySelector('#right-content > ytmusic-settings-button')
        ?.insertAdjacentHTML('beforebegin', settingHTML);
      const setting = document.querySelector<HTMLElement>(
        '#music-together-setting-button',
      );
      const icon = document.querySelector<SVGElement>(
        '#music-together-setting-button > svg',
      );
      const spinner = document.querySelector<HTMLElement>(
        '#music-together-setting-button > tp-yt-paper-spinner-lite',
      );
      if (!setting || !icon || !spinner) {
        console.warn('Music Together: Cannot inject html');
        console.log(setting, icon, spinner);
        return;
      }

      this.elements = {
        setting,
        icon,
        spinner,
      };

      this.stateInterval = window.setInterval(() => {
        if (this.connection?.mode !== 'host') return;

        // changes are sent as they happen, so while paused this is a heartbeat
        this.progressTicks += 1;
        if (
          this.playerApi?.getPlayerState() === 2 &&
          this.progressTicks % PAUSED_PROGRESS_EVERY !== 0
        )
          return;

        this.sendProgress();
      }, 1000);

      /* UI */
      const hostPopup = createHostPopup({
        onItemClick: (id) => {
          if (id === 'music-together-close') {
            this.onStop();
            this.api?.handleAddToToastAction?.(
              createAddToToastAction(t('plugins.music-together.toast.closed')),
            );
            hostPopup.dismiss();
          }

          if (id === 'music-together-copy-id') {
            navigator.clipboard
              .writeText(this.connection?.id ?? '')
              .then(() => {
                this.api?.handleAddToToastAction?.(
                  createAddToToastAction(
                    t('plugins.music-together.toast.id-copied'),
                  ),
                );
                hostPopup.dismiss();
              })
              .catch(() => {
                this.api?.handleAddToToastAction?.(
                  createAddToToastAction(
                    t('plugins.music-together.toast.id-copy-failed'),
                  ),
                );
                hostPopup.dismiss();
              });
          }

          if (id === 'music-together-permission') {
            if (this.permission === 'all') this.permission = 'host-only';
            else if (this.permission === 'playlist') this.permission = 'all';
            else if (this.permission === 'host-only')
              this.permission = 'playlist';
            this.connection
              ?.broadcast('PERMISSION', this.permission)
              .catch(logError);

            hostPopup.setPermission(this.permission);
            guestPopup.setPermission(this.permission);
            settingPopup.setPermission(this.permission);

            const permissionLabel = t(
              `plugins.music-together.menu.permission.${this.permission}`,
            );
            this.api?.handleAddToToastAction?.(
              createAddToToastAction(
                t('plugins.music-together.toast.permission-changed', {
                  permission: permissionLabel,
                }),
              ),
            );
            const item = hostPopup.items.find((it) => it?.element.id === id);
            if (item?.type === 'item') {
              item.setText(t('plugins.music-together.menu.set-permission'));
            }
          }
        },
      });
      const guestPopup = createGuestPopup({
        onItemClick: (id) => {
          if (id === 'music-together-disconnect') {
            this.onStop();
            this.api?.handleAddToToastAction?.(
              createAddToToastAction(
                t('plugins.music-together.toast.disconnected'),
              ),
            );
            guestPopup.dismiss();
          }
        },
      });
      const settingPopup = createSettingPopup({
        onItemClick: async (id) => {
          if (id === 'music-together-host') {
            settingPopup.dismiss();
            this.showSpinner();
            const result = await this.onHost();
            this.hideSpinner();

            if (result) {
              navigator.clipboard
                .writeText(this.connection?.id ?? '')
                .then(() => {
                  this.api?.handleAddToToastAction?.(
                    createAddToToastAction(
                      t('plugins.music-together.toast.id-copied'),
                    ),
                  );
                  hostPopup.showAtAnchor(setting);
                })
                .catch(() => {
                  this.api?.handleAddToToastAction?.(
                    createAddToToastAction(
                      t('plugins.music-together.toast.id-copy-failed'),
                    ),
                  );
                  hostPopup.showAtAnchor(setting);
                });
            } else {
              this.api?.handleAddToToastAction?.(
                createAddToToastAction(
                  t('plugins.music-together.toast.host-failed'),
                ),
              );
            }
          }

          if (id === 'music-together-join') {
            settingPopup.dismiss();
            this.showSpinner();
            const result = await this.onJoin();
            this.hideSpinner();

            if (result) {
              this.api?.handleAddToToastAction?.(
                createAddToToastAction(
                  t('plugins.music-together.toast.joined'),
                ),
              );
              guestPopup.showAtAnchor(setting);
            } else {
              this.api?.handleAddToToastAction?.(
                createAddToToastAction(
                  t('plugins.music-together.toast.join-failed'),
                ),
              );
            }
          }
        },
      });
      this.popups = {
        host: hostPopup,
        guest: guestPopup,
        setting: settingPopup,
      };
      // the label stays empty until the permission changes otherwise
      [hostPopup, guestPopup, settingPopup].forEach((popup) =>
        popup.setPermission(this.permission),
      );
      setting.addEventListener('click', () => {
        let popup = settingPopup;
        if (this.connection?.mode === 'host') popup = hostPopup;
        if (this.connection?.mode === 'guest') popup = guestPopup;

        // close any popup left over from a different mode
        [settingPopup, hostPopup, guestPopup].forEach((other) => {
          if (other !== popup) other.dismiss();
        });
        popup.toggleAtAnchor(setting);
      });

      /* account data getter */
      this.initMyProfile();
    },
    onPlayerApiReady(playerApi) {
      this.queue = new Queue({
        owner: {
          id: this.connection?.id ?? '',
          ...this.me!,
        },
        getProfile: (id) => this.profiles[id] ?? this.knownProfiles[id],
        getPlayingVideoId: () => this.playerApi?.getVideoData()?.video_id,
      });
      this.playerApi = playerApi;
      this.hold.setPlayer(
        playerApi,
        (a, b) => this.queue?.isSameSong(a, b) ?? a === b,
      );

      this.playerApi.addEventListener(
        'onStateChange',
        this.videoStateChangeListener,
      );
      document.addEventListener('videodatachange', this.videoChangeListener);
    },
    stop() {
      const dividers = Array.from(
        document.querySelectorAll('.music-together-divider'),
      );
      dividers.forEach((divider) => divider.remove());

      this.elements.setting?.remove();
      this.onStop();
      // popups live in <body>, re-enabling the plugin would add them again
      Object.values(this.popups).forEach((popup) => popup?.element.remove());
      if (typeof this.stateInterval === 'number')
        clearInterval(this.stateInterval);
      if (this.playerApi)
        this.playerApi.removeEventListener(
          'onStateChange',
          this.videoStateChangeListener,
        );
      if (this.videoChangeListener)
        document.removeEventListener(
          'videodatachange',
          this.videoChangeListener,
        );
    },
  },
});
