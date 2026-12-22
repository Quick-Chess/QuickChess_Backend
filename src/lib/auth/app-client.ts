/**
 * The mobile apps (GitHub issue #99). The bundled Android app runs on https://localhost, where
 * the API's cookies are never sent, so apps log in with tokens instead:
 *
 *   X-QuickChess-Client: android/<version>   says "I am the app, version <version>": the login
 *                                            routes answer with tokens in the body, not cookies
 *   Authorization: Bearer <access token>     who is calling, on every other request
 *
 * Websites never send either header. A page on another site can't either: both are custom
 * headers, so the browser first asks the API (CORS preflight), and only allowed origins pass.
 *
 * The app is moving to the website's cookies (frontend epic #135): its page then runs on
 * https://chess.quadtekk.in and sends no custom header. It says which version it is in its
 * User-Agent instead (GitHub issue #145), added by the native app:
 *
 *   User-Agent: Mozilla/5.0 (Linux; Android 14; …) … QuickChessAndroid/1.4.2
 *
 * That is used only where the version matters (the minimum app version, Insights). It does NOT
 * make a request a token request: an app identified by its User-Agent uses cookies, exactly like
 * the website. (A User-Agent is easy to fake; faking it only changes those two, neither of which
 * is a security check.)
 */
import { BadRequestError } from '../errors/index.js';

export const CLIENT_HEADER = 'x-quickchess-client';

/** The app platforms the API knows. */
export type AppPlatform = 'android';

export interface AppClient {
  platform: AppPlatform;
  /** The native app's version name, e.g. "1.4.2". */
  version: string;
}

// "android/1.4.2", also "android/1.4.2-debug" (debug builds add a suffix).
const CLIENT_PATTERN = /^(android)\/(\d{1,5}\.\d{1,5}\.\d{1,5})(?:[-+][\w.-]{1,40})?$/;

/**
 * The app a request (or a WebSocket's `client` query) says it is; undefined for websites (no
 * value). 400 BAD_CLIENT for a value that isn't a known app and version.
 */
export function readAppClient(value: string | string[] | undefined | null): AppClient | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const match = typeof value === 'string' ? CLIENT_PATTERN.exec(value.trim()) : null;
  if (!match) {
    throw new BadRequestError('Unknown app or version', { code: 'BAD_CLIENT' });
  }
  return { platform: match[1] as AppPlatform, version: match[2]! };
}

// "… QuickChessAndroid/1.4.2" anywhere in the User-Agent, also with a debug build's suffix.
const USER_AGENT_PATTERN =
  /(?:^|\s)QuickChessAndroid\/(\d{1,5}\.\d{1,5}\.\d{1,5})(?:[-+][\w.-]{1,40})?(?=\s|$)/;
// Longer User-Agents aren't ours (Android WebView's is about 200 characters).
const MAX_USER_AGENT_LENGTH = 1024;

/**
 * The app a User-Agent says it is (GitHub issue #145); undefined for anything else. Never
 * throws: browsers' User-Agents are not ours to judge.
 */
export function readAppClientFromUserAgent(userAgent: string | undefined): AppClient | undefined {
  if (!userAgent || userAgent.length > MAX_USER_AGENT_LENGTH) return undefined;
  const match = USER_AGENT_PATTERN.exec(userAgent);
  return match ? { platform: 'android', version: match[1]! } : undefined;
}

/**
 * Which app and version a request comes from, for the version check: the X-QuickChess-Client
 * header of today's token-based apps first, else the User-Agent of the cookie-based app (#145).
 * 400 BAD_CLIENT only for a bad header, as before.
 */
export function readAppClientOf(
  headers: Record<string, string | string[] | undefined>,
): AppClient | undefined {
  const userAgent = headers['user-agent'];
  return (
    readAppClient(headers[CLIENT_HEADER]) ??
    readAppClientFromUserAgent(typeof userAgent === 'string' ? userAgent : undefined)
  );
}

/**
 * The Home Screen app (the website installed from the browser, frontend #68) says so with this
 * header, value "home-screen"; the Insights page counts it apart from the website (#106).
 */
export const SURFACE_HEADER = 'x-quickchess-surface';

/**
 * Which client a request comes from, for the Insights numbers (#106). Never throws: a bad client
 * header is refused elsewhere, here it just counts as the website.
 */
export function readClientKind(headers: Record<string, string | string[] | undefined>): {
  client: 'website' | 'home-screen' | 'android';
  androidVersion?: string;
} {
  try {
    const app = readAppClientOf(headers);
    if (app) return { client: 'android', androidVersion: app.version };
  } catch {
    // counted as the website
  }
  return { client: headers[SURFACE_HEADER] === 'home-screen' ? 'home-screen' : 'website' };
}

/** The token in "Authorization: Bearer <token>"; undefined without one. */
export function readBearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const match = /^Bearer\s+([\w-]+\.[\w-]+\.[\w-]+)\s*$/i.exec(header);
  if (!match) {
    throw new BadRequestError('Malformed Authorization header', { code: 'BAD_AUTHORIZATION' });
  }
  return match[1];
}
