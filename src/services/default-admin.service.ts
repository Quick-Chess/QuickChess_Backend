/**
 * The default admin (GitHub issue #133): the dashboard's account, from ADMIN_USERNAME, ADMIN_EMAIL
 * and ADMIN_PASSWORD in .env. Run once at every startup (server.ts):
 *
 *   no account has that username or email  → created, with role 'admin' and that password
 *   it exists and is an admin              → nothing (a password changed since is kept)
 *   a player has that username or email    → nothing; an error is logged (never promoted: the
 *                                            dashboard would go to whoever took the name)
 *
 * Two servers starting at once on one database (parallel end-to-end runs on the shared test
 * database) may both try to create it: the loser's insert is refused, it looks again, finds the
 * admin and starts normally.
 *
 * An admin is a normal user: it can also play. It is created directly in better-auth's tables
 * (internal adapter), not through sign-up: no session is opened, and reserved names such as
 * "admin" are allowed (they are refused to players only).
 */
import { ADMIN_ROLE, getAuth } from '../auth/auth.js';
import { env } from '../config/env.js';
import { logger as rootLogger } from '../lib/logger/index.js';
import { signupSchema } from '../validators/auth.validators.js';

const logger = rootLogger.child({ service: 'admin' });

/** What happened at startup, for the tests and the log. */
export type DefaultAdminResult = 'created' | 'exists' | 'taken-by-player';

/** The settings, checked with the sign-up rules. A bad value stops the start, naming the setting. */
function readDefaultAdminSettings(): { username: string; email: string; password: string } {
  const result = signupSchema.safeParse({
    username: env.ADMIN_USERNAME,
    email: env.ADMIN_EMAIL,
    password: env.ADMIN_PASSWORD,
  });
  if (!result.success) {
    // Only the field and the rule, never the value (it may be the password).
    const problems = result.error.issues.map(
      ({ path, message }) => `ADMIN_${String(path[0]).toUpperCase()}: ${message}`,
    );
    throw new Error(`Invalid default admin settings:\n${problems.join('\n')}`);
  }
  return result.data;
}

type AuthContext = Awaited<ReturnType<typeof getAuth>['$context']>;

/**
 * What already holds the admin's username or email: nothing, an admin, or a player. A player
 * holding either one means the default admin can't be created.
 */
async function findExistingAccount(
  context: AuthContext,
  username: string,
  email: string,
): Promise<'none' | 'admin' | 'player'> {
  const byUsername = await context.adapter.findOne<{ id: string; role?: string | null }>({
    model: 'user',
    where: [{ field: 'username', value: username }],
  });
  const byEmail = (await context.internalAdapter.findUserByEmail(email))?.user as
    { id: string; role?: string | null } | undefined;
  const existing = [byUsername, byEmail].filter((user) => user !== null && user !== undefined);
  if (existing.length === 0) return 'none';
  return existing.every((user) => user.role === ADMIN_ROLE) ? 'admin' : 'player';
}

/** Create the default admin if no account has its username or email yet. */
export async function ensureDefaultAdmin(): Promise<DefaultAdminResult> {
  const { username, email, password } = readDefaultAdminSettings();
  const context = await getAuth().$context;

  const existing = await findExistingAccount(context, username, email);
  if (existing === 'admin') return 'exists';
  if (existing === 'player') {
    logger.error(
      'default admin not created: a player already has ADMIN_USERNAME or ADMIN_EMAIL; ' +
        'choose another in .env',
      { adminUsername: username },
    );
    return 'taken-by-player';
  }

  let user: { id: string };
  try {
    user = await context.internalAdapter.createUser(
      {
        username,
        displayUsername: username,
        name: username,
        email,
        // Verified from the start (GitHub issue #18): the address comes from .env, and an
        // unverified account can't sign in.
        emailVerified: true,
        verifiedAt: new Date(),
        role: ADMIN_ROLE,
      },
      // How it was created, as better-auth's own admin route says it.
      { method: 'admin' },
    );
  } catch (error) {
    // Another server created it at the same moment (several servers starting on one database,
    // e.g. parallel end-to-end runs on the shared test database): the unique index refused this
    // insert. Look once more; if it is now an admin, that's the one we wanted.
    if ((await findExistingAccount(context, username, email)) === 'admin') return 'exists';
    throw error;
  }
  try {
    // The password, like a sign-up's: a 'credential' account with its bcrypt hash.
    await context.internalAdapter.linkAccount({
      userId: user.id,
      providerId: 'credential',
      accountId: user.id,
      password: await context.password.hash(password),
    });
  } catch (error) {
    // No admin without a password: remove it, so the next start tries again.
    await context.internalAdapter.deleteUser(user.id);
    throw error;
  }
  logger.info('default admin created', { adminUsername: username });
  return 'created';
}
