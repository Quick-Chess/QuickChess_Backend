/**
 * better-auth for the tests (GitHub issue #131): the app's own configuration (createAuth), on
 * better-auth's in-memory adapter instead of Postgres. Every test runs the real session code
 * (sign-up, sign-in, the session cookie, sign-out and its hook) with no database.
 *
 * tests/setup-repositories.ts installs it before every test file (setAuth). Its data is
 * `authStore`: users, sessions, accounts (passwords), verifications. clearUsers() empties it.
 */
import { memoryAdapter } from 'better-auth/adapters/memory';
import { makeSignature } from 'better-auth/crypto';
import { createAuth, getAuth, type Auth } from '../../src/auth/auth.js';
import { env } from '../../src/config/env.js';

/** One row of better-auth's in-memory store. */
type StoredRow = Record<string, unknown>;

/** better-auth's tables, as plain arrays (its model names). */
export const authStore: Record<'user' | 'session' | 'account' | 'verification', StoredRow[]> = {
  user: [],
  session: [],
  account: [],
  verification: [],
};

export const testAuth: Auth = createAuth(memoryAdapter(authStore));

/** Forget every account and session. */
export function clearUsers(): void {
  for (const rows of Object.values(authStore)) rows.length = 0;
}

/** A user as stored (the fields the tests read). */
export interface StoredUser {
  id: string;
  username: string;
  email: string;
  emailVerified: boolean;
  /** When the email was verified (GitHub issue #18). */
  verifiedAt?: Date | null;
  createdAt: Date;
  /** The admin plugin's fields (GitHub issue #133). */
  role?: string;
  banned?: boolean | null;
  banReason?: string | null;
  banExpires?: Date | null;
}

/** The stored users. */
export function storedUsers(): StoredUser[] {
  return authStore.user as unknown as StoredUser[];
}

/** The stored sessions. */
export function storedSessions(): { id: string; userId: string; expiresAt: Date }[] {
  return authStore.session as unknown as { id: string; userId: string; expiresAt: Date }[];
}

/**
 * Mark a signed-up account's email as verified, so it can sign in, for tests that aren't about the
 * code (that is email-verification.test.ts). On the instance in use: memory, or PGlite in tests/db.
 */
export async function markEmailVerified(email: string): Promise<void> {
  const { internalAdapter } = await getAuth().$context;
  const found = await internalAdapter.findUserByEmail(email);
  if (!found) throw new Error('no account with this email');
  await internalAdapter.updateUser(found.user.id, { emailVerified: true });
}

/**
 * A user and a signed-in session for them, without the sign-up route (no bcrypt, so tests stay
 * fast). Returns the Cookie header a browser would send: `qc.session_token=<token>.<signature>`.
 */
export async function createUserWithSession(
  username: string,
  { role = 'user' }: { role?: 'user' | 'admin' } = {},
): Promise<{
  userId: string;
  sessionId: string;
  cookie: string;
}> {
  const context = await testAuth.$context;
  const user = await context.internalAdapter.createUser(
    {
      username,
      displayUsername: username,
      name: username,
      email: `${username}@example.com`,
      emailVerified: true, // only a verified account has a session (GitHub issue #18)
      role, // the admin plugin's field (GitHub issue #133)
    },
    { method: 'email-password' },
  );
  return { userId: user.id, ...(await createSessionFor(user.id)) };
}

/**
 * Another signed-in session for an existing user (another device), and its cookie, signed like
 * better-auth's: `qc.session_token=<token>.<signature>`.
 */
export async function createSessionFor(
  userId: string,
): Promise<{ sessionId: string; cookie: string }> {
  const context = await testAuth.$context;
  const session = await context.internalAdapter.createSession(userId);
  const signature = await makeSignature(session.token, env.BETTER_AUTH_SECRET);
  const cookie = `${context.authCookies.sessionToken.name}=${session.token}.${signature}`;
  return { sessionId: session.id, cookie };
}
