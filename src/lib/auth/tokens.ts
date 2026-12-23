/**
 * The admin's token: a JWT signed with JWT_SECRET, holding only the admin's id.
 *
 * Players' sessions are better-auth's since GitHub issue #131 (src/auth/auth.ts); the admin
 * dashboard still has its own login until #133 moves admins to better-auth too, and this file,
 * JWT_SECRET and `jose` go after that (#137).
 *
 * Signed is not encrypted: anyone holding a JWT can read it, but not change it. So it holds
 * nothing private.
 *
 * This is the ONLY file that knows we use `jose`.
 */
import { SignJWT, jwtVerify } from 'jose';
import { env } from '../../config/env.js';

const secretKey = new TextEncoder().encode(env.JWT_SECRET);

// HS256 = HMAC-SHA256 with a shared secret. Only this algorithm is accepted.
const ALGORITHM = 'HS256';

// In the token's "aud" claim: tokens of other kinds (the players' old ones) are never accepted.
const AUDIENCE = 'admin';

/** How long an admin stays logged in. There is no renewal: log in again after that. */
export const ADMIN_TOKEN_TTL_MS = 8 * 60 * 60 * 1000;

/** An admin's only token (the dashboard login): just the admin's id. */
export function createAdminToken(adminId: string): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: ALGORITHM })
    .setAudience(AUDIENCE)
    .setSubject(adminId)
    .setIssuedAt()
    .setExpirationTime(new Date(Date.now() + ADMIN_TOKEN_TTL_MS))
    .sign(secretKey);
}

/** The admin id in a valid admin token, or undefined if it is fake, changed or expired. */
export async function readAdminToken(token: string): Promise<string | undefined> {
  try {
    const { payload } = await jwtVerify(token, secretKey, {
      algorithms: [ALGORITHM],
      audience: AUDIENCE,
    });
    return payload.sub;
  } catch {
    return undefined; // fake, changed, expired, or another kind of token
  }
}
