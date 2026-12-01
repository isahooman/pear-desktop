import path from 'node:path';

import { app, type BrowserWindow } from 'electron';

import { getSongControls } from './song-controls';

/** Scheme for app commands, e.g. `<APP_PROTOCOL>://playPause` */
export const APP_PROTOCOL =
  '\u0079\u006f\u0075\u0074\u0075\u0062\u0065\u006d\u0075\u0073\u0069\u0063';

/**
 * Scheme for opening music links in the app, e.g. `ytmusic://watch?v=...`,
 * or a regular link with its scheme swapped:
 * `ytmusic://music.<yt>.com/playlist?list=...`
 */
export const LINK_PROTOCOL = 'ytmusic';

const YT = '\u0079\u006f\u0075\u0074\u0075\u0062\u0065';
const MUSIC_HOST = `music.${YT}.com`;
const MUSIC_ORIGIN = `https://${MUSIC_HOST}`;
const VIDEO_HOSTS = new Set([`${YT}.com`, `www.${YT}.com`, `m.${YT}.com`]);
const SHORT_HOST = 'youtu.be';

const VIDEO_ID = /^[\w-]{11}$/;
const PLAYLIST_ID = /^(?:PL|RD|UU|OLAK5uy_)[\w-]{10,}$/;

let protocolHandler: ((cmd: string, ...args: string[]) => void) | undefined;

function registerProtocolClient(scheme: string) {
  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(scheme, process.execPath, [
      path.resolve(process.argv[1]),
    ]);
  } else {
    app.setAsDefaultProtocolClient(scheme);
  }
}

export function setupProtocolHandler(win: BrowserWindow) {
  registerProtocolClient(APP_PROTOCOL);
  registerProtocolClient(LINK_PROTOCOL);

  const songControls = getSongControls(win);

  protocolHandler = ((cmd: keyof typeof songControls, ...args) => {
    if (Object.keys(songControls).includes(cmd)) {
      // @ts-expect-error: cmd is a key of songControls
      songControls[cmd](...args);
    }
  }) as (cmd: string, ...args: string[]) => void;
}

/**
 * Turns a `ytmusic://` link into a web URL. Accepted forms:
 * - `ytmusic://watch?v=ID`, `ytmusic://playlist?list=ID`, `ytmusic://browse/ID`, ...
 * - `ytmusic://ID` (a bare video or playlist ID)
 * - `ytmusic://music.<yt>.com/watch?v=ID` (any supported host)
 * - `ytmusic://https://music.<yt>.com/watch?v=ID`
 */
function parseLinkProtocol(link: string): URL | undefined {
  const rest = link
    .slice(LINK_PROTOCOL.length + 1)
    .replace(/^\/+/, '')
    // browsers sometimes append a slash, e.g. `ytmusic://ID/`
    .replace(/\/+(?=[?#]|$)/, '');

  // a nested `https://` link; some launchers drop its colon (`https//`)
  if (/^https?(?::|\/\/)/i.test(rest)) {
    return URL.parse(rest.replace(/^https?:?\/*/i, 'https://')) ?? undefined;
  }
  if (VIDEO_ID.test(rest)) {
    return new URL(`/watch?v=${rest}`, MUSIC_ORIGIN);
  }
  if (PLAYLIST_ID.test(rest)) {
    return new URL(`/playlist?list=${rest}`, MUSIC_ORIGIN);
  }

  const firstSegment = rest.split(/[/?#]/, 1)[0];
  if (firstSegment.includes('.')) {
    return URL.parse(`https://${rest}`) ?? undefined;
  }
  return URL.parse(`${MUSIC_ORIGIN}/${rest}`) ?? undefined;
}

/**
 * Maps a web URL onto the music site. Returns `undefined` for anything that
 * isn't a music or video link, so the app never loads an arbitrary page.
 */
function toMusicSite(url: URL): string | undefined {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return undefined;
  }
  const host = url.hostname.toLowerCase();

  if (host === MUSIC_HOST) {
    url.protocol = 'https:';
    return url.toString();
  }

  if (host === SHORT_HOST) {
    const id = url.pathname.split('/')[1];
    if (!id || !VIDEO_ID.test(id)) {
      return undefined;
    }
    const target = new URL('/watch', MUSIC_ORIGIN);
    target.search = new URLSearchParams([
      ['v', id],
      ...[...url.searchParams].filter(([key]) => key !== 'v'),
    ]).toString();
    return target.toString();
  }

  if (VIDEO_HOSTS.has(host)) {
    const target = new URL(url.pathname, MUSIC_ORIGIN);
    target.search = url.search;

    const [, section, id] = url.pathname.split('/');
    if (
      (section === 'shorts' || section === 'embed' || section === 'live') &&
      id &&
      VIDEO_ID.test(id)
    ) {
      target.pathname = '/watch';
      target.searchParams.set('v', id);
    } else if (section === 'results') {
      target.pathname = '/search';
      target.search = '';
      const query = url.searchParams.get('search_query');
      if (query) {
        target.searchParams.set('q', query);
      }
    }
    return target.toString();
  }

  return undefined;
}

/**
 * Converts a `ytmusic://` link, or a music/video web link, into a URL the app
 * can load. Returns `undefined` if the input isn't one of those.
 */
export function toMusicUrl(link: string): string | undefined {
  const input = link.trim();
  const url = input.toLowerCase().startsWith(`${LINK_PROTOCOL}:`)
    ? parseLinkProtocol(input)
    : URL.parse(input);
  return url ? toMusicSite(url) : undefined;
}

/**
 * Finds a music link (e.g. `ytmusic://watch?v=...` or
 * https://music.<yt>.com/watch?v=...) among command line arguments, so it
 * can be opened by the app.
 */
export function findMusicUrl(args: string[]): string | undefined {
  for (const arg of args) {
    const musicUrl = toMusicUrl(arg);
    if (musicUrl) {
      return musicUrl;
    }
  }
  return undefined;
}

export function handleProtocol(cmd: string, ...args: string[]) {
  protocolHandler?.(cmd, ...args);
}

export function changeProtocolHandler(
  f: (cmd: string, ...args: string[]) => void,
) {
  protocolHandler = f;
}
