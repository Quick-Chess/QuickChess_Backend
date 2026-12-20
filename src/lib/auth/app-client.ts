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
    const app = readAppClient(headers[CLIENT_HEADER]);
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
