/**
 * HTTP for the load test (GitHub issue #257): signing in the load-test accounts and the game
 * routes. Every request carries the Origin the server allows and, once signed in, the session
 * cookie, sent by hand: k6's cookie jar is per virtual user, and each user has two accounts.
 *
 * A sign-in ends the account's other sessions (one device per account), so each virtual user
 * signs in its accounts once and keeps the cookies for every later game.
 */
import http, { type RefinedResponse, type ResponseType } from 'k6/http';
import { sleep } from 'k6';
import { accountName } from '../lib/accounts.ts';
import { BASE_URL, ORIGIN, PASSWORD, PREFIX } from './config.ts';
import { failedActions, refused, signInTime } from './metrics.ts';

export const SESSION_COOKIE = 'qc.session_token';

type Response = RefinedResponse<ResponseType | undefined>;

/** Signed-in accounts of this virtual user: account number → its Cookie header. */
const sessions = new Map<number, string>();

function headers(cookie?: string): Record<string, string> {
  const result: Record<string, string> = { Origin: ORIGIN, 'Content-Type': 'application/json' };
  if (cookie) result.Cookie = cookie;
  return result;
}

/** A request with only the cookie given: nothing from k6's jar. */
export function request(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  cookie: string | undefined,
  body?: unknown,
  name = `${method} ${path.replace(/\/games\/[^/]+$/, '/games/:id')}`,
): Response {
  return http.request(
    method,
    `${BASE_URL}${path}`,
    body === undefined ? null : JSON.stringify(body),
    {
      headers: headers(cookie),
      jar: new http.CookieJar(),
      tags: { name },
      // 4xx and 5xx are answers the scripts look at: 409, 429 and 503 are expected under load.
      responseCallback: http.expectedStatuses({ min: 200, max: 499 }),
    },
  );
}

/** The error code of a refused request ({ code } or { error: { code } }), if any. */
export function errorCode(response: Response): string {
  try {
    const body = response.json() as Record<string, unknown> | null;
    const nested = body?.error as Record<string, unknown> | undefined;
    return String(body?.code ?? nested?.code ?? response.status);
  } catch {
    return String(response.status);
  }
}

/**
 * Sign in account `index` and return its Cookie header. A 429 (the sign-in limit per address)
 * waits for X-Retry-After and tries again, up to 5 times. Throws when it can't sign in.
 */
export function signIn(index: number): string {
  const username = accountName(PREFIX, index);
  for (let attempt = 1; attempt <= 5; attempt++) {
    const response = request(
      'POST',
      '/api/auth/sign-in/username',
      undefined,
      { username, password: PASSWORD },
      'sign_in',
    );
    signInTime.add(response.timings.duration);
    if (response.status === 200) {
      const cookie = response.cookies[SESSION_COOKIE]?.[0]?.value;
      failedActions.add(!cookie, { action: 'sign_in' });
      if (!cookie) throw new Error(`Sign-in of ${username}: no ${SESSION_COOKIE} cookie`);
      return `${SESSION_COOKIE}=${cookie}`;
    }
    if (response.status === 429) {
      refused.add(1, { reason: 'sign_in_rate_limited' });
      sleep(Math.min(60, Number(response.headers['X-Retry-After'] ?? 5) || 5));
      continue;
    }
    failedActions.add(true, { action: 'sign_in' });
    throw new Error(`Sign-in of ${username}: ${response.status} ${errorCode(response)}`);
  }
  failedActions.add(true, { action: 'sign_in' });
  throw new Error(`Sign-in of ${username}: still refused (429) after 5 tries`);
}

/** The Cookie header of account `index`, signing it in the first time. */
export function sessionOf(index: number): string {
  let cookie = sessions.get(index);
  if (!cookie) {
    cookie = signIn(index);
    sessions.set(index, cookie);
  }
  return cookie;
}

/** Forget a session the server no longer accepts (401): the next sessionOf signs in again. */
export function forgetSession(index: number): void {
  sessions.delete(index);
}

/** The account's game waiting or being played (GET /me/game), or null. */
export function currentGame(cookie: string): { gameId: string; status: string } | null {
  const response = request('GET', '/me/game', cookie);
  if (response.status !== 200) throw new Error(`GET /me/game: ${response.status}`);
  return response.json() as { gameId: string; status: string } | null;
}
