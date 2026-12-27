/**
 * better-auth: the sign-in system of QuickChess (GitHub epic #138). Every login and session is
 * one of its sessions (GitHub issue #131), for the website and the Android app alike (the app's
 * page runs on the website's address, frontend #136). app.ts serves it under /api/auth (e.g.
 * POST /api/auth/sign-in/username); requirePlayer and the WebSocket read its sessions
 * (services/players.service.ts). It is the only way to sign up, in and out: the old /auth/* URLs
 * were removed in #161.
 *
 *   users / accounts / sessions / verifications   its tables (src/db/schema/)
 *   passwords                                     bcrypt, as before (lib/auth/password.ts)
 *   usernames                                     the username plugin, with today's rules, plus
 *                                                 reserved names at sign-up (auth.validators.ts)
 *   the session                                   the httpOnly cookie qc.session_token: 7 days,
 *                                                 renewed by use (see SESSION below)
 *   one device per account                        signing in (or up) ends the user's other
 *                                                 sessions (the session hooks below)
 *   admins and bans                               the admin plugin (GitHub issue #133): users.role
 *                                                 'admin' may use the dashboard; a banned user
 *                                                 can't sign in, and banning ends their sessions
 *   limits                                        its rate limiter, per IP address (#5): sign-in
 *                                                 and sign-up attempts (see rateLimit below)
 *   deleting an account                           its delete-user route (GitHub issue #17), with
 *                                                 our checks and steps (see user.deleteUser below)
 *
 * Every setting is passed in explicitly: better-auth would otherwise read BETTER_AUTH_* from
 * process.env itself and pick some defaults from NODE_ENV (its rate limit, its origin check), and
 * this project reads settings only through config/env.ts and behaves the same everywhere.
 */
import { betterAuth, type BetterAuthOptions } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { admin, username } from 'better-auth/plugins';
import { env } from '../config/env.js';
import { getDb, type Database } from '../db/client.js';
import { accounts, sessions, users, verifications } from '../db/schema/index.js';
import { hashPassword, verifyPassword } from '../lib/auth/password.js';
import { buildFieldIssues } from '../lib/errors/index.js';
import { logger } from '../lib/logger/index.js';
import {
  detachPreparedGames,
  findDeletionRefusal,
  prepareGamesDetach,
} from '../services/account-deletion.service.js';
import {
  announceSessionEnd,
  emitSessionEnded,
  rememberReplacedSession,
  takeSessionEndReason,
} from '../services/session-events.js';
import {
  fitsPasswordLimit,
  hasUsernameFormat,
  PASSWORD_TOO_LONG,
  playerSignupSchema,
} from '../validators/auth.validators.js';
import { buildLogContext } from './log-context.js';

/** Throw better-auth's APIError if this account can't be deleted now (account-deletion.service.ts). */
function refuseDeletionIfNeeded(user: { id: string; role?: string | null }): void {
  const refusal = findDeletionRefusal(user);
  if (refusal) {
    const { status, ...body } = refusal;
    throw new APIError(status, body);
  }
}

const authLogger = logger.child({ service: 'auth' });

/** better-auth's routes that take a password, and the body fields that carry one. */
const PATHS_WITH_PASSWORD = new Set([
  '/sign-up/email',
  '/sign-in/email',
  '/sign-in/username',
  '/change-password',
  '/reset-password',
  '/verify-password',
]);
const PASSWORD_FIELDS = ['password', 'newPassword', 'currentPassword'] as const;

/**
 * better-auth's routes that answer `{ token, user }`: the session token in the body as well as in
 * the cookie (for clients without cookies). QuickChess only uses the httpOnly cookie, so the token
 * is taken out of the body: page JavaScript (an XSS bug) can't read it there either (#131). The
 * user's id is taken out too (no ids to the frontend).
 */
const PATHS_ANSWERING_WITH_TOKEN = new Set([
  '/sign-up/email',
  '/sign-in/email',
  '/sign-in/username',
]);

/** The session fields get-session doesn't send to browsers: the token and the ids. */
const SESSION_FIELDS_NOT_SENT = ['token', 'id', 'userId'];

type FieldMap = Record<string, unknown>;

const isFieldMap = (value: unknown): value is FieldMap =>
  typeof value === 'object' && value !== null;

/** get-session's answer when there is a session (null otherwise). */
function isSessionAnswer(value: unknown): value is { session: FieldMap; user: FieldMap } {
  return isFieldMap(value) && isFieldMap(value.session) && isFieldMap(value.user);
}

/** A copy without the named fields (the original is left alone: better-auth may still use it). */
function omitFields(source: FieldMap, fields: readonly string[]): FieldMap {
  return Object.fromEntries(Object.entries(source).filter(([key]) => !fields.includes(key)));
}

const normalizeUsername = (value: string) => value.trim().toLowerCase();

/** The role that may use the admin dashboard (users.role, GitHub issue #133). */
export const ADMIN_ROLE = 'admin';

/**
 * Every HTTP route of the admin plugin (GitHub issue #133), answered with 404. The dashboard uses
 * this server's own admin API instead (routes/admin.routes.ts: requireAdmin, our error format,
 * usernames rather than ids), which calls the plugin's functions on the server
 * (services/admin-users.service.ts: listUsers, banUser, unbanUser, revokeUserSessions; disabledPaths
 * only blocks HTTP). The rest is never used: impersonation (an admin is a normal player), creating,
 * changing or deleting users and passwords, roles (the one admin comes from .env,
 * services/default-admin.service.ts), and session tokens.
 */
const ADMIN_PLUGIN_PATHS = [
  '/admin/list-users',
  '/admin/ban-user',
  '/admin/unban-user',
  '/admin/revoke-user-sessions',
  '/admin/set-role',
  '/admin/get-user',
  '/admin/create-user',
  '/admin/update-user',
  '/admin/remove-user',
  '/admin/set-user-password',
  '/admin/list-user-sessions',
  '/admin/revoke-user-session',
  '/admin/impersonate-user',
  '/admin/stop-impersonating',
  '/admin/has-permission',
];

/** "Your account is suspended until 2 Jan 2027: cheating" — the sign-in refusal of a banned user. */
export function describeBan({
  banReason,
  banExpires,
}: {
  banReason?: string | null;
  banExpires?: Date | string | null;
}): string {
  const until = banExpires
    ? ` until ${new Date(banExpires).toLocaleDateString('en-GB', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: 'UTC',
      })}`
    : '';
  return `Your account is suspended${until}${banReason ? `: ${banReason}` : ''}`;
}

const DAY_SECONDS = 24 * 60 * 60;

/**
 * How long a session lasts (GitHub issue #131). Constants rather than settings: they are the same
 * everywhere, and the tests move the clock instead of shortening them.
 *   expiresIn   7 days after it was last renewed
 *   updateAge   renewed (another 7 days, and a new cookie) on the first use after 1 day, so a
 *               player who comes back within a week stays signed in
 *   cookieCache the session is also kept for 5 minutes in a second signed cookie
 *               (qc.session_data), so most requests need no database read. The price: a session
 *               ended elsewhere (signed out on another device, later a ban) still passes HTTP
 *               checks for up to 5 minutes. The WebSocket never uses it (players.service.ts) and
 *               its sockets close at once (the session hook below).
 *   freshAge    0: a session of any age may delete its account without the password (GitHub
 *               issue #17; the app asks for a confirmation instead). better-auth's default, one
 *               day, would refuse a session signed in more than a day ago with SESSION_EXPIRED
 *               until the player signs in again. It also applies to /list-sessions and
 *               /unlink-account, both unused (disabledPaths; no linked accounts yet).
 */
export const SESSION = {
  expiresIn: 7 * DAY_SECONDS,
  updateAge: DAY_SECONDS,
  cookieCache: { enabled: true, maxAge: 5 * 60 },
  freshAge: 0,
} as const;

/** Where better-auth keeps its users and sessions: Postgres, or memory in the tests. */
export type AuthDatabase = BetterAuthOptions['database'];

/** The Postgres tables (src/db/schema/), for createAuth. */
export function createDrizzleAuthDatabase(db: Database): AuthDatabase {
  return drizzleAdapter(db, {
    provider: 'pg',
    // Its models (user, session, …) are these tables: usePlural maps "user" to `users`.
    schema: { users, sessions, accounts, verifications },
    usePlural: true,
    // A sign-up writes the user and its password account together, or neither.
    transaction: true,
  });
}

export function createAuth(database: AuthDatabase) {
  // The instance itself, for the session hook when better-auth gives it no request context.
  const self: { auth?: { $context: Promise<{ internalAdapter: SessionStore }> } } = {};
  const auth = betterAuth({
    appName: 'QuickChess',
    baseURL: env.BETTER_AUTH_URL,
    basePath: '/api/auth',
    secret: env.BETTER_AUTH_SECRET,
    // The pages allowed to call it: the website (CORS_ORIGINS). The Android app's page runs on
    // the website's address too (frontend #136), so it signs in with the same cookies.
    trustedOrigins: env.CORS_ORIGINS,
    // Routes QuickChess doesn't use, answered with 404 before any of their code runs.
    // /update-user: players can't rename themselves; it would accept a reserved username, a
    // made-up displayUsername or image. Turned back on, with its rules, by a rename feature.
    // /list-sessions and /change-password answer with session tokens in the body (every device's
    // token; the new session's token), which page JavaScript could read, and nothing in the app
    // uses them yet. Turned back on with the features that need them, their tokens removed
    // like sign-in's (the hook below). (PR #163 review)
    // /delete-user/callback: the link of a deletion confirmed by email; deletion is confirmed in
    // the app instead (GitHub issue #17), so no such email is sent.
    disabledPaths: [
      '/update-user',
      '/list-sessions',
      '/change-password',
      '/delete-user/callback',
      ...ADMIN_PLUGIN_PATHS,
    ],

    database,
    advanced: {
      // Ids stay UUIDs, like every user id so far (games.white_user_id refers to them).
      database: { generateId: 'uuid' },
      // Its check of the Origin against trustedOrigins (requests with cookies): on everywhere.
      // Its default turns it off when NODE_ENV is "test", which would let the tests pass
      // without it.
      disableOriginCheck: false,
      // Cookies: qc.session_token (and qc.session_data, the cache). The same flags as the old
      // login's cookie: httpOnly (page JavaScript can't read it), SameSite=Lax (other sites'
      // requests don't carry it; check-origin.ts covers the rest), Secure (https only; browsers
      // also accept it on http://localhost). useSecureCookies stays off only because it would
      // rename them __Secure-qc.…, which some browsers refuse on http://localhost (local
      // development, the end-to-end tests); Secure itself is always set.
      cookiePrefix: 'qc',
      useSecureCookies: false,
      defaultCookieAttributes: { httpOnly: true, sameSite: 'lax', secure: true, path: '/' },
      // The client's address for its limiter (rateLimit below, GitHub issue #5): X-Real-IP,
      // which nginx sets to the address that connected to it, replacing whatever the client
      // sent (docs/production-checklist.md). better-auth only sees headers, not Express's
      // req.ip. Without the header (your machine, the end-to-end tests: no nginx) every client
      // shares one count per route, and better-auth logs a warning once.
      ipAddress: { ipAddressHeaders: ['x-real-ip'] },
    },
    session: SESSION,

    // The session rules (services/session-events.ts):
    // - a new session (sign-in, sign-up) ends the user's other sessions: one device per account.
    //   Their game connections close with "Signed in on another device"; the new device opens
    //   the running game and plays on.
    // - every ended session is announced with why it ended, and the WebSocket layer closes its
    //   connections (ws-server.ts). better-auth runs the delete hook for every deleted row, one
    //   by one also when it deletes several at once.
    databaseHooks: {
      session: {
        create: {
          after: async (session, context) => {
            const store =
              context?.context.internalAdapter ?? (await self.auth?.$context)?.internalAdapter;
            if (!store) return;
            const others = (await store.listSessions(session.userId)).filter(
              (other) => other.token !== session.token,
            );
            for (const other of others) {
              announceSessionEnd(other.token, 'signed_in_elsewhere');
              rememberReplacedSession(other.token, other.expiresAt);
              await store.deleteSession(other.token);
            }
            if (others.length > 0) {
              authLogger.info('signed in on another device: other sessions ended', {
                userId: session.userId,
                ended: others.length,
              });
            }
          },
        },
        delete: {
          after: async (session, context) => {
            let reason = takeSessionEndReason(session.token, session.expiresAt);
            if (reason === 'ended') {
              const store =
                context?.context.internalAdapter ?? (await self.auth?.$context)?.internalAdapter;
              const user = store ? await store.findUserById(session.userId) : undefined;
              // Deleting an account (#17): better-auth deletes its sessions with the user, in one
              // transaction, and runs this hook after it commits, so the user is gone (null).
              if (user === null) reason = 'account_deleted';
              // Banning (the admin plugin, #133) marks the user banned, then deletes their
              // sessions: their game connections are told "Account suspended".
              else if (user && 'banned' in user && user.banned === true) reason = 'banned';
            }
            emitSessionEnded({ userId: session.userId, sessionId: session.id, reason });
          },
        },
      },
    },

    // Deleting an account (GitHub issue #17): POST /api/auth/delete-user, signed in, no password
    // (SESSION.freshAge). Immediate, no grace period. better-auth runs beforeDelete, then deletes
    // the user's sessions, accounts and user row in one transaction (the session hook above runs
    // for each session after it commits: "Account deleted"; the games keep their rows, the
    // database clears their user ids: on delete set null), clears the cookies, runs afterDelete.
    // Nothing changes before that transaction, so a deletion that fails leaves the account as it
    // was. (PR #214 review)
    user: {
      deleteUser: {
        enabled: true,
        beforeDelete: async (user) => {
          // Refused for an admin, a player with a game, or anyone with a game page open
          // (services/account-deletion.service.ts).
          refuseDeletionIfNeeded(user);
          // The ids of its saved games, while they still point to the user.
          await prepareGamesDetach(user.id);
          // Again, last, right before the row is deleted: a game created or a game page opened
          // while the step above waited refuses it too (#215, #216).
          refuseDeletionIfNeeded(user);
        },
        afterDelete: async (user) => {
          authLogger.info('account deleted', { userId: user.id });
          await detachPreparedGames(user.id);
        },
      },
    },

    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      // Characters; the real limit is 72 bytes, checked in the hook below.
      maxPasswordLength: 72,
      password: {
        hash: hashPassword,
        verify: ({ hash, password }) => verifyPassword(password, hash),
      },
    },

    plugins: [
      username({
        // Today's rules (validators/auth.validators.ts): 3–30 visible ASCII characters, not an
        // email, compared trimmed and lowercase. Its default allows only a-z, 0-9, _ and . —
        // which would refuse names like "dan-1".
        minUsernameLength: 3,
        maxUsernameLength: 30,
        usernameNormalization: normalizeUsername,
        usernameValidator: hasUsernameFormat,
        validationOrder: { username: 'post-normalization' },
      }),
      // Admins and bans (GitHub issue #133): users.role, banned, banReason, banExpires. Its HTTP
      // routes are off (ADMIN_PLUGIN_PATHS); the admin API behind requireAdmin calls its
      // functions. The plugin also declares sessions.impersonatedBy, so the column exists
      // (migration 0010); it stays empty because impersonation is off (its routes are in
      // ADMIN_PLUGIN_PATHS), and get-session sends it as null (#137).
      admin({
        bannedUserMessage: (user) => describeBan(user),
      }),
    ],

    hooks: {
      // Runs before every better-auth route, before the plugins' own checks.
      before: createAuthMiddleware(async (ctx) => {
        // Sign-out: the session it is about to delete ended because its device logged out.
        if (ctx.path === '/sign-out') {
          const token = await ctx.getSignedCookie(
            ctx.context.authCookies.sessionToken.name,
            ctx.context.secret,
          );
          if (token) announceSessionEnd(token, 'signed_out');
          return;
        }
        if (!PATHS_WITH_PASSWORD.has(ctx.path)) return;
        const body: Record<string, unknown> = ctx.body ?? {};

        // bcrypt uses only the first 72 BYTES; better-auth counts characters, so a long password
        // in another alphabet would be cut without anyone knowing. Refused.
        const tooLong = PASSWORD_FIELDS.some((field) => {
          const value = body[field];
          return typeof value === 'string' && !fitsPasswordLimit(value);
        });
        if (tooLong) {
          throw new APIError('BAD_REQUEST', {
            code: 'PASSWORD_TOO_LONG',
            message: PASSWORD_TOO_LONG,
          });
        }

        if (ctx.path === '/sign-up/email') {
          // QuickChess's sign-up rules (auth.validators.ts), with reserved usernames (players
          // only: the default admin may use them). Changed in place, so the plugins and the
          // route see it.
          const result = playerSignupSchema.safeParse(body);
          if (!result.success) {
            // `details`: one { path, message } per problem, as the error handler gives the
            // other routes, so the sign-up page shows each message under its field (GitHub
            // issue #172). `message` is the first problem, for clients that show only one.
            throw new APIError('BAD_REQUEST', {
              code: 'VALIDATION_ERROR',
              message: result.error.issues[0]?.message ?? 'Invalid sign-up details',
              details: buildFieldIssues(result.error, 'body'),
            });
          }
          const { username: name, email } = result.data;
          // better-auth requires a name; QuickChess shows the username. displayUsername is set
          // to it too, so nobody can pick e.g. "Admin (official)" there, and no image is taken.
          Object.assign(body, { username: name, email, name, displayUsername: name });
          delete body.image;
        }
      }),
      // Runs after every better-auth route. Changes the answer in place, so the cookies it set
      // (Set-Cookie headers) are untouched.
      after: createAuthMiddleware(async (ctx) => {
        const returned: unknown = ctx.context.returned;
        if (PATHS_ANSWERING_WITH_TOKEN.has(ctx.path)) {
          if (returned && typeof returned === 'object') Reflect.deleteProperty(returned, 'token');
          // And the user without its id (no ids to the frontend).
          if (isFieldMap(returned) && isFieldMap(returned.user)) {
            return ctx.json({ ...returned, user: omitFields(returned.user, ['id']) });
          }
          return;
        }
        // GET /api/auth/get-session answers { session, user } with the session token, the
        // session id and the user id: browsers get it without them (no ids to the frontend).
        // Only for HTTP requests (ctx.request): the server's own auth.api.getSession calls
        // (players.service.ts) need the ids and have no request.
        if (ctx.path === '/get-session' && ctx.request && isSessionAnswer(returned)) {
          return ctx.json({
            session: omitFields(returned.session, SESSION_FIELDS_NOT_SENT),
            user: omitFields(returned.user, ['id']),
          });
        }
      }),
    },

    // Its limiter (GitHub issue #5), per IP address (advanced.ipAddress above) and route, in this
    // server's memory: a restart forgets it, like the live games. `enabled` is set because its
    // default depends on NODE_ENV. Over a limit, better-auth answers 429 itself
    // ({ message } and X-Retry-After) before any hook runs; the request log and the Insights
    // numbers count it like every 429 (request-logger.ts).
    // Each count (per IP address and route) starts again only after a whole window with no
    // allowed request: the window runs from the last allowed one, not the first.
    //   every route      100, window 10 s (its default)
    //   /sign-in/…       RATE_LIMIT_SIGN_IN, window 15 min, each sign-in route counted on its own
    //   /sign-up/…       RATE_LIMIT_SIGN_UP, window 1 hour
    rateLimit: {
      enabled: true,
      storage: 'memory',
      customRules: {
        '/sign-in/*': { window: 15 * 60, max: env.RATE_LIMIT_SIGN_IN },
        '/sign-up/*': { window: 60 * 60, max: env.RATE_LIMIT_SIGN_UP },
      },
    },
    telemetry: { enabled: false },
    // Its messages go to this project's logs (saved and shown on the admin dashboard), with
    // their arguments laid out so the logger can hide secrets in them (log-context.ts).
    logger: {
      log(level, message, ...args) {
        if (level === 'debug') return;
        authLogger[level](message, buildLogContext(args));
      },
    },
  });
  self.auth = auth;
  return auth;
}

/** The part of better-auth's internal adapter the session hooks use. */
interface SessionStore {
  listSessions(userId: string): Promise<{ token: string; expiresAt: Date }[]>;
  deleteSession(token: string): Promise<void>;
  findUserById(userId: string): Promise<object | null>;
}

export type Auth = ReturnType<typeof createAuth>;

// ── The active instance ──────────────────────────────────────────────────────

let instance: Auth | undefined;

/** The app's instance, on Postgres (created on first use). */
export function getAuth(): Auth {
  instance ??= createAuth(createDrizzleAuthDatabase(getDb()));
  return instance;
}

/**
 * Replace the instance, like the repositories' setXRepository: the tests use one on memory
 * (tests/support/test-auth.ts) or on PGlite (tests/db/).
 */
export function setAuth(replacement: Auth): void {
  instance = replacement;
}
