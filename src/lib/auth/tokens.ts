/**
 * Login tokens: signed JWTs.
 *
 * The token holds only the user id ("sub") and an expiry, signed with JWT_SECRET. The server
 * checks the signature and expiry; no lookup is needed, so tokens keep working after a server
 * restart.
 *
 * Anyone can DECODE a JWT; the signature only proves it wasn't changed. So it holds nothing
 * private.
 *
 * This is the ONLY file that knows we use `jose`.
 */
import { SignJWT, jwtVerify } from 'jose';
import { env } from '../../config/env.js';
import { UnauthorizedError } from '../errors/index.js';

const secretKey = new TextEncoder().encode(env.JWT_SECRET);

// HS256 = HMAC-SHA256 with a shared secret. Only this algorithm is accepted.
const ALGORITHM = 'HS256';

/** A signed token for this user, valid for JWT_TTL (e.g. 7 days). */
export async function createLoginToken(userId: string): Promise<string> {
  return new SignJWT()
    .setProtectedHeader({ alg: ALGORITHM })
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime(env.JWT_TTL)
    .sign(secretKey);
}

/** The user id in a valid token. Throws 401 if the token is fake, changed or expired. */
export async function verifyLoginToken(token: string): Promise<string> {
  try {
    const { payload } = await jwtVerify(token, secretKey, { algorithms: [ALGORITHM] });
    if (payload.sub) return payload.sub;
  } catch {
    // fake, changed or expired: handled below
  }
  throw new UnauthorizedError('Invalid or expired login token', { code: 'INVALID_TOKEN' });
}
