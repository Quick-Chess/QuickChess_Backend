/**
 * supertest, but every request carries an allowed `Origin` header, like a request from the
 * frontend. The backend refuses requests that change something when they have no allowed
 * Origin (lib/auth/allowed-origins.ts). A test about that rule sets its own Origin.
 */
import supertest from 'supertest';

/** The frontend origin in the tests' CORS_ORIGINS (tests/setup-env.ts). */
export const TEST_ORIGIN = 'http://localhost:5173';

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

export function request(app: Parameters<typeof supertest>[0]) {
  const agent = supertest(app);
  const withOrigin = (method: Method) => (url: string) =>
    agent[method](url).set('Origin', TEST_ORIGIN);
  return {
    get: withOrigin('get'),
    post: withOrigin('post'),
    put: withOrigin('put'),
    patch: withOrigin('patch'),
    delete: withOrigin('delete'),
  };
}
