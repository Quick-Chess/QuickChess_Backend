/**
 * Logins: start one, keep it going, end it. One refresh_tokens row per login (per device).
 *
 * A renewal (POST /auth/refresh) gives the row a new 16-character id, moves its expiry
 * REFRESH_TOKEN_TTL ahead, and gives the browser new tokens. The old refresh token stops working
 * at once. So a login lasts until it goes unused for REFRESH_TOKEN_TTL, or until logout deletes
 * the row.
 */
import { randomInt } from 'node:crypto';
import type { UserTokens } from '../lib/auth/session-cookies.js';
import {
  createAccessToken,
  createRefreshToken,
  readRefreshToken,
  REFRESH_TOKEN_TTL_MS,
} from '../lib/auth/tokens.js';
import { UnauthorizedError } from '../lib/errors/index.js';
import { getRefreshTokensRepository } from '../repositories/refresh-tokens.repository.js';

const TOKEN_ID_LENGTH = 16;
const TOKEN_ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** The part of a user the tokens need. */
export interface TokenUser {
  id: string;
  username: string;
}

/** A login or signup: a new row, and the tokens for the browser. */
export async function issueTokens(user: TokenUser): Promise<UserTokens> {
  const now = new Date();
  const tokenId = generateTokenId();
  await getRefreshTokensRepository().insert({ userId: user.id, tokenId }, getExpiryDate(now));
  return createTokens(user, tokenId);
}

/** New tokens for a still valid refresh token. 401 if it is fake, expired or already replaced. */
export async function renewTokens(refreshToken: string): Promise<UserTokens> {
  const invalidTokenError = new UnauthorizedError('Please log in again', { code: 'INVALID_TOKEN' });

  const tokenKey = await readRefreshToken(refreshToken);
  if (!tokenKey) throw invalidTokenError;

  const now = new Date();
  const newTokenId = generateTokenId();
  const username = await getRefreshTokensRepository().renew(tokenKey, {
    newTokenId,
    now,
    expiresAt: getExpiryDate(now),
  });
  if (!username) throw invalidTokenError;
  return createTokens({ id: tokenKey.userId, username }, newTokenId);
}

/** Login: clean up this user's expired rows (logins that were never logged out). */
export async function deleteExpiredRefreshTokens(userId: string): Promise<void> {
  await getRefreshTokensRepository().removeExpiredTokens(userId, new Date());
}

/**
 * Logout: that device's row is gone, so its refresh token is worthless. Returns whose login
 * ended, or undefined if none did: the token is fake or expired, or its row is already gone
 * (logged out before, or replaced by a renewal). A valid signature alone doesn't mean the login
 * still exists.
 */
export async function deleteRefreshToken(refreshToken: string): Promise<string | undefined> {
  const tokenKey = await readRefreshToken(refreshToken);
  if (!tokenKey) return undefined;
  const deleted = await getRefreshTokensRepository().remove(tokenKey);
  return deleted ? tokenKey.userId : undefined;
}

function getExpiryDate(now: Date): Date {
  return new Date(now.getTime() + REFRESH_TOKEN_TTL_MS);
}

/** Sixteen random characters. */
function generateTokenId(): string {
  return Array.from(
    { length: TOKEN_ID_LENGTH },
    () => TOKEN_ID_ALPHABET[randomInt(TOKEN_ID_ALPHABET.length)],
  ).join('');
}

async function createTokens(user: TokenUser, tokenId: string): Promise<UserTokens> {
  return {
    accessToken: await createAccessToken({ userId: user.id, username: user.username }),
    refreshToken: await createRefreshToken({ userId: user.id, tokenId }),
  };
}
