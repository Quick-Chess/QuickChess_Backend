/**
 * better-auth: the sign-in system replacing this project's own (GitHub epic #138). This is its
 * single instance; app.ts serves it under /api/auth (e.g. POST /api/auth/sign-in/username).
 *
 * Foundation only (GitHub issue #130): it runs next to the old /auth routes, which the app still
 * uses. Nothing switches over until #131, which also turns sign-up on; until then nobody can
 * create an account here that the current app couldn't log into.
 *
 *   users / accounts / sessions / verifications   its tables (src/db/schema/)
 *   passwords                                     bcrypt, as before (lib/auth/password.ts)
 *   usernames                                     the username plugin, with today's rules, plus
 *                                                 reserved names at sign-up (auth.validators.ts)
 *
 * Every setting is passed in explicitly: better-auth would otherwise read BETTER_AUTH_* from
 * process.env itself and pick some defaults from NODE_ENV (e.g. its rate limit), and this project
 * reads settings only through config/env.ts and behaves the same everywhere.
 */
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { username } from 'better-auth/plugins';
import { env } from '../config/env.js';
import { getDb, type Database } from '../db/client.js';
import { accounts, sessions, users, verifications } from '../db/schema/index.js';
import { hashPassword, verifyPassword } from '../lib/auth/password.js';
import { logger } from '../lib/logger/index.js';
import {
  fitsPasswordLimit,
  hasUsernameFormat,
  PASSWORD_TOO_LONG,
  playerSignupSchema,
} from '../validators/auth.validators.js';

const authLogger = logger.child({ service: 'auth' });

/** better-auth's routes that take a password. */
const PATHS_WITH_PASSWORD = new Set(['/sign-up/email', '/sign-in/email', '/sign-in/username']);

const normalizeUsername = (value: string) => value.trim().toLowerCase();

export interface AuthSettings {
  /**
   * Whether players can sign up here. Off in the app until the switch-over (#131); the tests
   * build their own instance with it on.
   */
  signUpEnabled: boolean;
}

export function createAuth(db: Database, settings: AuthSettings) {
  return betterAuth({
    appName: 'QuickChess',
    baseURL: env.BETTER_AUTH_URL,
    basePath: '/api/auth',
    secret: env.BETTER_AUTH_SECRET,
    // The pages allowed to call it: the same as the rest of the API (lib/auth/allowed-origins.ts).
    trustedOrigins: [...env.CORS_ORIGINS, ...env.APP_ORIGINS],

    database: drizzleAdapter(db, {
      provider: 'pg',
      // Its models (user, session, …) are these tables: usePlural maps "user" to `users`.
      schema: { users, sessions, accounts, verifications },
      usePlural: true,
      // A sign-up writes the user and its password account together, or neither.
      transaction: true,
    }),
    // Ids stay UUIDs, like every user id so far (games.white_user_id refers to them).
    advanced: { database: { generateId: 'uuid' } },

    emailAndPassword: {
      enabled: true,
      disableSignUp: !settings.signUpEnabled,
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
    ],

    hooks: {
      // Runs before every better-auth route, before the plugins' own checks.
      before: createAuthMiddleware(async (ctx) => {
        if (!PATHS_WITH_PASSWORD.has(ctx.path)) return;
        const body: Record<string, unknown> = ctx.body ?? {};

        // bcrypt uses only the first 72 BYTES; better-auth counts characters, so a long password
        // in another alphabet would be cut without anyone knowing. Refused, as on /auth.
        if (typeof body.password === 'string' && !fitsPasswordLimit(body.password)) {
          throw new APIError('BAD_REQUEST', {
            code: 'PASSWORD_TOO_LONG',
            message: PASSWORD_TOO_LONG,
          });
        }

        if (ctx.path === '/sign-up/email') {
          // The same rules as /auth/signup, plus reserved usernames (players only: the admin
          // script may use them). Changed in place, so the plugins and the route see it.
          const result = playerSignupSchema.safeParse(body);
          if (!result.success) {
            throw new APIError('BAD_REQUEST', {
              code: 'VALIDATION_ERROR',
              message: result.error.issues[0]?.message ?? 'Invalid sign-up details',
            });
          }
          const { username: name, email } = result.data;
          // better-auth requires a name; QuickChess shows the username.
          Object.assign(body, { username: name, email, name });
        }
      }),
    },

    // Its own limiter is off until GitHub issue #5 (it needs the real client address behind
    // nginx). Set here because its default depends on NODE_ENV.
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
    // Its messages go to this project's logs (saved and shown on the admin dashboard).
    logger: {
      log(level, message, ...args) {
        if (level === 'debug') return;
        const [first] = args;
        const context =
          first instanceof Error ? { err: first } : args.length ? { args } : undefined;
        authLogger[level](message, context);
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;

/** The app's instance: sign-up off until the switch-over (GitHub issue #131). */
export const auth: Auth = createAuth(getDb(), { signUpEnabled: false });
