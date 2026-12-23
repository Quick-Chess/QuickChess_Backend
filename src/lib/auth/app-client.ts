/**
 * Which client a request comes from: the website, the Home Screen app, or the Android app.
 *
 * The Android app uses the website's cookies (its page runs on https://chess.quadtekk.in,
 * frontend #136) and says which version it is in its User-Agent (GitHub issue #145), added by
 * the native app:
 *
 *   User-Agent: Mozilla/5.0 (Linux; Android 14; …) … QuickChessAndroid/1.4.2
 *
 * That is used only where the version matters (the minimum app version, Insights). A User-Agent
 * is easy to fake; faking it only changes those two, neither of which is a security check.
 */

/** The app platforms the API knows. */
export type AppPlatform = 'android';

export interface AppClient {
  platform: AppPlatform;
  /** The native app's version name, e.g. "1.4.2". */
  version: string;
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

/** Which app and version a request comes from (its User-Agent); undefined for websites. */
export function readAppClientOf(
  headers: Record<string, string | string[] | undefined>,
): AppClient | undefined {
  const userAgent = headers['user-agent'];
  return readAppClientFromUserAgent(typeof userAgent === 'string' ? userAgent : undefined);
}

/**
 * The Home Screen app (the website installed from the browser, frontend #68) says so with this
 * header, value "home-screen"; the Insights page counts it apart from the website (#106).
 */
export const SURFACE_HEADER = 'x-quickchess-surface';

/** Which client a request comes from, for the Insights numbers (#106). Never throws. */
export function readClientKind(headers: Record<string, string | string[] | undefined>): {
  client: 'website' | 'home-screen' | 'android';
  androidVersion?: string;
} {
  const app = readAppClientOf(headers);
  if (app) return { client: 'android', androidVersion: app.version };
  return { client: headers[SURFACE_HEADER] === 'home-screen' ? 'home-screen' : 'website' };
}
