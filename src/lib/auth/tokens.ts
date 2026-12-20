/**
 * A logged-in user's two tokens, both JWTs signed with JWT_SECRET:
 *
 *   access token  (ACCESS_TOKEN_TTL)  user id + username. Enough to know who is calling, so
 *                                     checking it needs no database call.
 *   refresh token (REFRESH_TOKEN_TTL) user id + token id. Only good for getting
 *                                     new tokens, and only while its refresh_tokens row exists
 *                                     (services/refresh-tokens.service.ts).
 *
 * Signed is not encrypted: anyone holding a JWT can read it, but not change it. So they hold
 * nothing private.
 *
 * This is the ONLY file that knows we use `jose`.
 */
import { SignJWT, errors, jwtVerify, type JWTPayload } from 'jose';
import { env } from '../../config/env.js';

const secretKey = new TextEncoder().encode(env.JWT_SECRET);

// HS256 = HMAC-SHA256 with a shared secret. Only this algorithm is accepted.
const ALGORITHM = 'HS256';

/** In each token's "aud" claim, so one kind is never accepted as the other. */
type TokenKind = 'access' | 'refresh' | 'admin';

const TTL_UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** "15m" → 900000 (the format is checked in config/env.ts). */
function parseTtlMs(ttl: string): number {
  return Number(ttl.slice(0, -1)) * TTL_UNIT_MS[ttl.slice(-1) as keyof typeof TTL_UNIT_MS];
}

export const ACCESS_TOKEN_TTL_MS = parseTtlMs(env.ACCESS_TOKEN_TTL);
export const REFRESH_TOKEN_TTL_MS = parseTtlMs(env.REFRESH_TOKEN_TTL);

/** How long an admin stays logged in. There is no renewal: log in again after that. */
export const ADMIN_TOKEN_TTL_MS = 8 * TTL_UNIT_MS.h;

export interface AccessTokenClaims {
  userId: string;
  username: string;
}

/** What a valid access token says, and until when it is good. */
export interface AccessTokenContents extends AccessTokenClaims {
  /** When the token stops working (ms since 1970). */
  expiresAt: number;
}

/** What a refresh token holds: the key of its login row in `refresh_tokens`. */
export interface RefreshTokenKey {
  userId: string;
  /** With the user id, it says which refresh_tokens row. */
  tokenId: string;
}

export function createAccessToken({ userId, username }: AccessTokenClaims): Promise<string> {
  return signToken('access', userId, { username }, ACCESS_TOKEN_TTL_MS);
}

export function createRefreshToken({ userId, tokenId }: RefreshTokenKey): Promise<string> {
  return signToken('refresh', userId, { tokenId }, REFRESH_TOKEN_TTL_MS);
}

/** What a valid access token says, or undefined if it is fake, changed or expired. */
export async function readAccessToken(token: string): Promise<AccessTokenContents | undefined> {
  const tokenUser = await verifyToken('access', token);
  return (
    tokenUser && {
      userId: tokenUser.sub!,
      username: tokenUser.username as string,
      expiresAt: tokenUser.exp! * 1000,
    }
  );
}

/**
 * Like readAccessToken, but says why a token is no good: 'expired' (genuine, but too old: renew
 * it) or 'invalid' (fake, changed, or another kind of token). For tokens sent as
 * "Authorization: Bearer" (apps), where there is no refresh cookie to tell the two apart.
 */
export async function checkAccessToken(
  token: string,
): Promise<AccessTokenContents | 'expired' | 'invalid'> {
  try {
    const { payload } = await jwtVerify(token, secretKey, {
      algorithms: [ALGORITHM],
      audience: 'access',
    });
    return {
      userId: payload.sub!,
      username: payload.username as string,
      expiresAt: payload.exp! * 1000,
    };
  } catch (error) {
    // jose checks the signature before the expiry: an expired token is a genuine one.
    return error instanceof errors.JWTExpired ? 'expired' : 'invalid';
  }
}

/** What a valid refresh token says, or undefined if it is fake, changed or expired. */
export async function readRefreshToken(token: string): Promise<RefreshTokenKey | undefined> {
  const tokenKey = await verifyToken('refresh', token);
  return tokenKey && { userId: tokenKey.sub!, tokenId: tokenKey.tokenId as string };
}

/** An admin's only token (the dashboard login): just the admin's id. */
export function createAdminToken(adminId: string): Promise<string> {
  return signToken('admin', adminId, {}, ADMIN_TOKEN_TTL_MS);
}

/** The admin id in a valid admin token, or undefined if it is fake, changed or expired. */
export async function readAdminToken(token: string): Promise<string | undefined> {
  return (await verifyToken('admin', token))?.sub;
}

function signToken(
  kind: TokenKind,
  userId: string,
  claims: Record<string, string>,
  ttlMs: number,
): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: ALGORITHM })
    .setAudience(kind)
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime(new Date(Date.now() + ttlMs))
    .sign(secretKey);
}

async function verifyToken(kind: TokenKind, token: string): Promise<JWTPayload | undefined> {
  try {
    const { payload } = await jwtVerify(token, secretKey, {
      algorithms: [ALGORITHM],
      audience: kind,
    });
    return payload;
  } catch {
    return undefined; // fake, changed, expired, or the other kind of token
  }
}
