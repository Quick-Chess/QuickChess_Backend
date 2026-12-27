/**
 * Routes are closed by default (GitHub issue #188): every route registered on the root router
 * (src/routes/index.ts) is sent a request without a session, and must answer 401, unless it is
 * on PUBLIC_ROUTES below. Adding a route without a guard fails here; making one public means
 * adding it to that list, which shows in review.
 *
 * better-auth's /api/auth/* is mounted in app.ts, not on this router, and has its own rules.
 *
 * Express doesn't publish its routes, so they are read from its router's fields (router 2.x:
 * a mounted router's layer has `rawPath` and `handle.stack`; a route's layer has `route.path`
 * and `route.methods`). If those change, the checks that routes were found fail loudly.
 */
import { describe, expect, it } from '@jest/globals';
import { createApp } from '../../../src/app.js';
import { apiRouter } from '../../../src/routes/index.js';
import { request } from '../../support/request.js';

/** The only routes that answer without a session. */
const PUBLIC_ROUTES = ['GET /health', 'GET /health/ready', 'GET /app/version', 'GET /bots'];

/** Without a session these need an admin's: their own 401 code. */
const ADMIN_PREFIX = '/admin';

const app = createApp();

interface Layer {
  rawPath?: unknown;
  route?: { path: string; methods: Record<string, boolean> };
  handle: { stack?: Layer[] };
}

/** "METHOD /path" for every route under this router, mounted at `prefix`. */
function listRoutes(stack: Layer[], prefix = ''): string[] {
  return stack.flatMap((layer) => {
    if (layer.route) {
      const path = layer.route.path === '/' && prefix ? '' : layer.route.path;
      return Object.keys(layer.route.methods).map(
        (method) => `${method.toUpperCase()} ${prefix}${path}`,
      );
    }
    // A mounted router (router.use('/games', gamesRoutes)); plain middleware has no stack.
    if (layer.handle.stack && typeof layer.rawPath === 'string') {
      return listRoutes(layer.handle.stack, prefix + layer.rawPath);
    }
    return [];
  });
}

const routes = listRoutes((apiRouter as unknown as { stack: Layer[] }).stack);

/** A path a request can be sent to: parameters get well-formed values. */
function toUrl(path: string): string {
  return path.replace(/:id\b/g, 'ABCDEFGH').replace(/:username\b/g, 'someone');
}

function send(route: string) {
  const [method, path] = route.split(' ') as [string, string];
  const agent = request(app);
  const url = toUrl(path);
  switch (method) {
    case 'GET':
      return agent.get(url);
    case 'POST':
      return agent.post(url);
    case 'DELETE':
      return agent.delete(url);
    case 'PUT':
      return agent.put(url);
    case 'PATCH':
      return agent.patch(url);
    default:
      throw new Error(`No request helper for ${route}`);
  }
}

describe('routes are closed by default (#188)', () => {
  it('finds the registered routes (the router fields this test reads still exist)', () => {
    expect(routes.length).toBeGreaterThan(20);
    expect(routes).toEqual(
      expect.arrayContaining([
        'GET /games/:id',
        'POST /games',
        'GET /me',
        'GET /insights/summary',
        'POST /admin/users/:username/ban',
      ]),
    );
  });

  it('every public route exists (the list has no stale entry)', () => {
    expect(routes).toEqual(expect.arrayContaining(PUBLIC_ROUTES));
  });

  it.each(routes.filter((route) => !PUBLIC_ROUTES.includes(route)))(
    '%s without a session → 401',
    async (route) => {
      const res = await send(route);

      expect(res.status).toBe(401);
      const isAdmin = route.split(' ')[1]!.startsWith(`${ADMIN_PREFIX}/`);
      expect(res.body.error.code).toBe(isAdmin ? 'ADMIN_LOGIN_REQUIRED' : 'MISSING_TOKEN');
    },
  );

  it.each(PUBLIC_ROUTES)('%s answers without a session', async (route) => {
    const res = await send(route);

    expect(res.status).not.toBe(401);
  });
});
