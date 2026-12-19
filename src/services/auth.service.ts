/**
 * Accounts: sign up, log in, "who am I".
 *
 * Inputs arrive validated and lowercased (validators/auth.validators.ts).
 * Never touches req/res; never returns passwordHash.
 */
import { checkLoginPassword, hashPassword } from '../lib/auth/password.js';
import type { SessionTokens, UserTokens } from '../lib/auth/session-cookies.js';
import { UnauthorizedError } from '../lib/errors/index.js';
import { logger as rootLogger } from '../lib/logger/index.js';
import { setRequestPlayer } from '../lib/request-context/index.js';
import {
  createEmailTakenError,
  getUsersRepository,
  createUsernameTakenError,
} from '../repositories/users.repository.js';
import type { UserRow } from '../db/schema/index.js';
import {
  deleteExpiredRefreshTokens,
  deleteRefreshToken,
  issueTokens,
} from './refresh-tokens.service.js';
import { emitSessionEnded } from './session-events.js';

const logger = rootLogger.child({ service: 'auth' });

/** A user as the browser sees it: no id, no password hash. */
export interface PublicUser {
  username: string;
  email: string;
  createdAt: Date;
}

export interface AuthResult {
  user: PublicUser;
  /** For the browser's cookies (the controller sets them). */
  tokens: UserTokens;
}

function buildPublicUser(user: UserRow): PublicUser {
  return { username: user.username, email: user.email, createdAt: user.createdAt };
}

export async function signup(signupDetails: {
  username: string;
  email: string;
  password: string;
}): Promise<AuthResult> {
  const usersRepository = getUsersRepository();
  // Checked before hashing (hashing is slow); the database checks again when inserting.
  if (await usersRepository.findUserByUsername(signupDetails.username))
    throw createUsernameTakenError();
  if (await usersRepository.findUserByEmail(signupDetails.email)) throw createEmailTakenError();

  const user = await usersRepository.createUser({
    username: signupDetails.username,
    email: signupDetails.email,
    passwordHash: await hashPassword(signupDetails.password),
  });
  return startSession(user, 'user signed up');
}

/** `login` is a username or an email. */
export async function login(loginCredentials: {
  login: string;
  password: string;
}): Promise<AuthResult> {
  const user = await checkLoginPassword(
    loginCredentials.password,
    await getUsersRepository().findUserByLogin(loginCredentials.login),
  );

  await deleteExpiredRefreshTokens(user.id);
  return startSession(user, 'user logged in');
}

/**
 * The end of signup and login: the user's tokens for this device, and from now on every log
 * entry of this request names the user.
 */
async function startSession(user: UserRow, logMessage: string): Promise<AuthResult> {
  const tokens = await issueTokens(user);
  setRequestPlayer({ userId: user.id, username: user.username });
  logger.info(logMessage);
  return { user: buildPublicUser(user), tokens };
}

/**
 * Log out: the user's login on this device ends. The user's open WebSocket connections are told
 * to renew their session (GitHub issue #2): this browser's can't any more, other devices' can.
 */
export async function logout(tokens: SessionTokens): Promise<void> {
  const userId = tokens.refresh && (await deleteRefreshToken(tokens.refresh));
  if (userId) emitSessionEnded(userId);
}

/** The user a valid token belongs to. 401 if the account no longer exists (deleted). */
export async function getUser(userId: string): Promise<PublicUser> {
  const user = await getUsersRepository().findUserById(userId);
  if (!user) {
    throw new UnauthorizedError('This account no longer exists', { code: 'INVALID_TOKEN' });
  }
  return buildPublicUser(user);
}
