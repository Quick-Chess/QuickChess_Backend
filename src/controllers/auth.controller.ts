/**
 * The old account URLs, /auth/*, as thin wrappers around better-auth (GitHub issue #131).
 *
 * TEMPORARY: removed in GitHub issue #161, once the website and the Android app call /api/auth/*
 * themselves (frontend #123) and MIN_ANDROID_VERSION is raised past the apps that don't.
 *
 * Why they exist: every session is a better-auth session since #131, but the frontend on main and
 * app 1.0.13 still sign in through these URLs, and a backend pull request's end-to-end check runs
 * against the frontend on main. So the URLs, request bodies, answers and error codes stay exactly
 * as before; only what's behind them changed. The cookie they set is better-auth's
 * (qc.session_token), which the browser sends from then on like the old one.
 *
 *   POST /auth/signup  { username, email, password } → 201 { user } + session cookie
 *   POST /auth/login   { login, password }           → 200 { user } + session cookie
 *                                                       (banned: 403 BANNED_USER, #133)
 *   POST /auth/logout                                → 204, session ended, cookie removed
 *   POST /auth/refresh                               → 401 MISSING_TOKEN, always
 */
import { fromNodeHeaders } from 'better-auth/node';
import { APIError } from 'better-auth/api';
import type { RequestHandler, Response } from 'express';
import { getAuth } from '../auth/auth.js';
import { ConflictError, ForbiddenError, UnauthorizedError } from '../lib/errors/index.js';
import { setRequestPlayer } from '../lib/request-context/index.js';
import { logger as rootLogger } from '../lib/logger/index.js';
import { NOT_SIGNED_IN, type PublicUser } from '../services/players.service.js';
import { isEmail, loginSchema, playerSignupSchema } from '../validators/auth.validators.js';

const logger = rootLogger.child({ service: 'auth' });

/** What better-auth returns for a signed-in user (the fields these answers use). */
interface SignedInUser {
  id: string;
  name: string;
  username?: string | null;
  email: string;
  createdAt: Date;
}

/** POST /auth/signup { username, email, password } → 201 { user } + session cookie */
export const signup: RequestHandler = async (req, res) => {
  // The same rules as before, and the same 400 VALIDATION_ERROR with per-field details;
  // reserved usernames are refused here too, as on /api/auth (auth.ts).
  const { username, email, password } = playerSignupSchema.parse(req.body);
  const { headers, response } = await callBetterAuth(async () => {
    try {
      return await getAuth().api.signUpEmail({
        body: { username, email, password, name: username },
        headers: fromNodeHeaders(req.headers),
        returnHeaders: true,
      });
    } catch (error) {
      throw await explainFailedSignup(error, username, email);
    }
  });
  startSession(res, headers, response.user, 'user signed up');
  res.status(201).json({ user: buildPublicUser(response.user) });
};

/**
 * Two sign-ups with the same username or email at the same moment both pass better-auth's
 * "already taken?" check; the database's unique index then refuses the second insert, and
 * better-auth reports only a generic FAILED_TO_CREATE_USER (seen in the end-to-end setup, where
 * two runs recreate the same test account at once). So look again: if the username or email now
 * exists, answer 409 USERNAME_TAKEN / EMAIL_TAKEN as before #131, and the losing run logs in.
 * Anything else stays unexpected (500). The schema has already lowercased both values, as
 * better-auth stores them.
 */
async function explainFailedSignup(error: unknown, username: string, email: string) {
  if (!(error instanceof APIError) || error.body?.code !== 'FAILED_TO_CREATE_USER') return error;
  const { adapter } = await getAuth().$context;
  const takenUsername = await adapter.findOne({
    model: 'user',
    where: [{ field: 'username', value: username }],
  });
  if (takenUsername) return new ConflictError('Username already taken', { code: 'USERNAME_TAKEN' });
  const takenEmail = await adapter.findOne({
    model: 'user',
    where: [{ field: 'email', value: email }],
  });
  if (takenEmail) return new ConflictError('Email already registered', { code: 'EMAIL_TAKEN' });
  return error;
}

/** POST /auth/login { login, password } → 200 { user } + session cookie. Login: username or email. */
export const login: RequestHandler = async (req, res) => {
  const { login: name, password } = loginSchema.parse(req.body);
  const headers = fromNodeHeaders(req.headers);
  // A username can't be an email address (auth.validators.ts), so the same email check decides.
  // Not "contains @": usernames like "a@b" are allowed and must sign in by username.
  const signIn = () =>
    isEmail(name)
      ? getAuth().api.signInEmail({ body: { email: name, password }, headers, returnHeaders: true })
      : getAuth().api.signInUsername({
          body: { username: name, password },
          headers,
          returnHeaders: true,
        });
  let result: Awaited<ReturnType<typeof signIn>>;
  try {
    result = await signIn();
  } catch (error) {
    // A banned account (GitHub issue #133): the ban and its reason, not "wrong password", so the
    // player knows why. The message is describeBan's (auth.ts).
    if (error instanceof APIError && error.body?.code === 'BANNED_USER') {
      throw new ForbiddenError(error.body.message ?? 'Your account is suspended', {
        code: 'BANNED_USER',
      });
    }
    // Any other refusal (4xx) is a wrong login, as before #131: a wrong password, an unknown user,
    // and also a login better-auth's own rules refuse before looking (USERNAME_TOO_SHORT,
    // INVALID_EMAIL…), which the old login answered with 401 too. A 5xx stays a 500.
    if (error instanceof APIError && error.statusCode >= 400 && error.statusCode < 500) {
      throw createInvalidCredentialsError();
    }
    throw error;
  }
  const { headers: responseHeaders, response } = result;
  if (!response) throw createInvalidCredentialsError();
  startSession(res, responseHeaders, response.user, 'user logged in');
  res.json({ user: buildPublicUser(response.user) });
};

/** POST /auth/refresh → 401: there is nothing to renew; better-auth renews sessions by itself. */
export const refresh: RequestHandler = () => {
  throw new UnauthorizedError(NOT_SIGNED_IN.message, { code: NOT_SIGNED_IN.code });
};

/**
 * POST /auth/logout → 204: better-auth deletes the session (its WebSocket connections close,
 * auth.ts) and removes the cookies. Without a session there is nothing to end: still 204.
 *
 * If deleting the session fails (e.g. the database can't be reached), the cookies are still
 * removed and the error logged: otherwise the 5-minute cache cookie would keep the browser
 * signed in, and the session cookie would work again once the database is back. The session
 * row then stays until it expires. (PR #163 review)
 */
export const logout: RequestHandler = async (req, res) => {
  try {
    const { headers } = await getAuth().api.signOut({
      headers: fromNodeHeaders(req.headers),
      returnHeaders: true,
    });
    res.append('Set-Cookie', headers.getSetCookie());
  } catch (error) {
    await expireSessionCookies(res);
    logger.error('logout failed: cookies removed, the session stays until it expires', {
      err: error,
    });
  }
  res.status(204).end();
};

/** Expire better-auth's session cookie and cache cookie, with the attributes it set them with. */
async function expireSessionCookies(res: Response): Promise<void> {
  const { authCookies } = await getAuth().$context;
  for (const { name, attributes } of [authCookies.sessionToken, authCookies.sessionData]) {
    res.clearCookie(name, {
      path: attributes.path ?? '/',
      domain: attributes.domain,
      secure: attributes.secure,
      httpOnly: attributes.httpOnly,
      sameSite: readSameSite(attributes.sameSite),
    });
  }
}

/** better-auth's SameSite value in Express's spelling. */
function readSameSite(value: string | undefined): 'lax' | 'strict' | 'none' | undefined {
  switch (value?.toLowerCase()) {
    case 'lax':
      return 'lax';
    case 'strict':
      return 'strict';
    case 'none':
      return 'none';
    default:
      return undefined;
  }
}

/** The new session's cookies, and from now on every log entry of this request names the user. */
function startSession(res: Response, headers: Headers, user: SignedInUser, message: string): void {
  res.append('Set-Cookie', headers.getSetCookie());
  setRequestPlayer({ userId: user.id, username: user.username ?? user.name });
  logger.info(message);
}

function buildPublicUser(user: SignedInUser): PublicUser {
  return { username: user.username ?? user.name, email: user.email, createdAt: user.createdAt };
}

const createInvalidCredentialsError = () =>
  new UnauthorizedError('Invalid login or password', { code: 'INVALID_CREDENTIALS' });

/**
 * better-auth's sign-up errors as the old codes, which the frontend on main and the end-to-end
 * setup read. Anything else is unexpected and goes on to the error handler (500). (Login maps
 * its errors itself: every refusal is INVALID_CREDENTIALS, except a ban.)
 */
const BETTER_AUTH_ERRORS: Record<string, () => Error> = {
  USERNAME_IS_ALREADY_TAKEN: () =>
    new ConflictError('Username already taken', { code: 'USERNAME_TAKEN' }),
  USER_ALREADY_EXISTS: () => new ConflictError('Email already registered', { code: 'EMAIL_TAKEN' }),
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL: () =>
    new ConflictError('Email already registered', { code: 'EMAIL_TAKEN' }),
};

async function callBetterAuth<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const code = error instanceof APIError ? error.body?.code : undefined;
    const mapped = code === undefined ? undefined : BETTER_AUTH_ERRORS[code];
    throw mapped ? mapped() : error;
  }
}
