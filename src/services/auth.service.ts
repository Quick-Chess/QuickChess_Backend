/**
 * Accounts: sign up, log in, "who am I".
 *
 * Inputs arrive validated and lowercased (validators/auth.validators.ts).
 * Never touches req/res; never returns passwordHash.
 */
import { hashPassword, verifyPassword, verifyPasswordDummy } from '../lib/auth/password.js';
import { createLoginToken } from '../lib/auth/tokens.js';
import { ConflictError, UnauthorizedError } from '../lib/errors/index.js';
import * as users from '../repositories/users.repository.js';
import type { UserRow } from '../db/schema/index.js';

/** A user as clients may see it: no password hash. */
export interface PublicUser {
  id: string;
  username: string;
  email: string;
  createdAt: Date;
}

export interface AuthResult {
  user: PublicUser;
  /** Send as `Authorization: Bearer <token>`. */
  token: string;
}

function toPublicUser(user: UserRow): PublicUser {
  return { id: user.id, username: user.username, email: user.email, createdAt: user.createdAt };
}

// Same message for "no such user" and "wrong password", so nobody can find out which
// usernames or emails exist.
const invalidCredentials = () =>
  new UnauthorizedError('Invalid login or password', { code: 'INVALID_CREDENTIALS' });

export async function signup(input: {
  username: string;
  email: string;
  password: string;
}): Promise<AuthResult> {
  // Checked before hashing (hashing is slow); the database checks again when inserting.
  if (await users.findUserByUsername(input.username)) {
    throw new ConflictError('Username already taken', { code: 'USERNAME_TAKEN' });
  }
  if (await users.findUserByEmail(input.email)) {
    throw new ConflictError('Email already registered', { code: 'EMAIL_TAKEN' });
  }

  const user = await users.createUser({
    username: input.username,
    email: input.email,
    passwordHash: await hashPassword(input.password),
  });
  return { user: toPublicUser(user), token: await createLoginToken(user.id) };
}

/** `login` is a username or an email (an email contains "@", a username can't). */
export async function login(input: { login: string; password: string }): Promise<AuthResult> {
  const user = input.login.includes('@')
    ? await users.findUserByEmail(input.login)
    : await users.findUserByUsername(input.login);

  if (!user) {
    await verifyPasswordDummy(input.password); // same response time as a wrong password
    throw invalidCredentials();
  }
  if (!(await verifyPassword(input.password, user.passwordHash))) throw invalidCredentials();

  return { user: toPublicUser(user), token: await createLoginToken(user.id) };
}

/** The user a valid token belongs to. 401 if the account no longer exists (deleted). */
export async function getUser(userId: string): Promise<PublicUser> {
  const user = await users.findUserById(userId);
  if (!user) {
    throw new UnauthorizedError('This account no longer exists', { code: 'INVALID_TOKEN' });
  }
  return toPublicUser(user);
}
