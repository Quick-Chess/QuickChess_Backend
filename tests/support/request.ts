/**
 * supertest, but every request carries an allowed `Origin` header, like a request from the
 * frontend. The backend refuses requests that change something when they have no allowed
 * Origin (lib/auth/allowed-origins.ts). A test about that rule sets its own Origin.
 *
 * Every request also comes from its own address (`X-Real-IP`, the header nginx sets and
 * better-auth's limiter reads, GitHub issue #5), as if each were a different visitor: the limits
 * keep their production values, and a file's sign-ins don't add up to them. A test about the
 * limits sets one address itself (`.set('X-Real-IP', …)` replaces this one).
 */
import supertest from 'supertest';

/** The frontend origin in the tests' CORS_ORIGINS (tests/setup-env.ts). */
export const TEST_ORIGIN = 'http://localhost:5173';

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

let requestsSent = 0;

/** A new address for every request: 10.x.y.z, counting up. */
function nextAddress(): string {
  requestsSent++;
  return `10.${(requestsSent >> 16) & 255}.${(requestsSent >> 8) & 255}.${requestsSent & 255}`;
}

export function request(app: Parameters<typeof supertest>[0]) {
  const agent = supertest(app);
  const withOrigin = (method: Method) => (url: string) =>
    agent[method](url).set('Origin', TEST_ORIGIN).set('X-Real-IP', nextAddress());
  return {
    get: withOrigin('get'),
    post: withOrigin('post'),
    put: withOrigin('put'),
    patch: withOrigin('patch'),
    delete: withOrigin('delete'),
  };
}
