/**
 * Builds the Express application without starting it: tests send requests to it without opening
 * a port, and server.ts owns the port, startup checks and shutdown.
 *
 * The middleware order matters: each request goes through them top to bottom.
 */
import { toNodeHandler } from 'better-auth/node';
import cors from 'cors';
import express, { type Express, type Router } from 'express';
import helmet from 'helmet';
import { getAuth } from './auth/auth.js';
import { env } from './config/env.js';
import { isAllowedOrigin } from './lib/auth/allowed-origins.js';
import { checkAppVersion } from './middlewares/check-app-version.js';
import { checkOrigin } from './middlewares/check-origin.js';
import { errorHandler } from './middlewares/error-handler.js';
import { notFound } from './middlewares/not-found.js';
import { requestContext } from './middlewares/request-context.js';
import { requestLogger } from './middlewares/request-logger.js';
import { apiRouter as defaultRouter } from './routes/index.js';

/** The largest request body accepted. */
const BODY_LIMIT = '100kb';

export interface CreateAppOptions {
  /** Tests pass their own routes. */
  router?: Router;
}

export function createApp({ router = defaultRouter }: CreateAppOptions = {}): Express {
  const app = express();

  // 0. The client's IP behind nginx (GitHub issue #6): req.ip is the address TRUST_PROXY_HOPS
  //    steps back in X-Forwarded-For (0: the connected address; the header is ignored). A number,
  //    never `true`, so a client can't choose its IP by sending the header itself. The WebSocket
  //    uses the same rule (lib/client-ip.ts).
  app.set('trust proxy', env.TRUST_PROXY_HOPS);

  // 1. Request ID + async context — first, so everything below can log with reqId.
  app.use(requestContext);

  // 2. Access log — registered early so it measures the full request duration.
  app.use(requestLogger);

  // 3. Security headers (CSP, HSTS, no-sniff, frameguard, no X-Powered-By, ...).
  app.use(helmet());

  // 4. CORS — which other browser origins may call this API (lib/auth/allowed-origins.ts): the
  //    website (CORS_ORIGINS), where the Android app's page also runs (frontend #136). With
  //    credentials, so it may send the session cookie (fetch with credentials:'include').
  //    exposedHeaders: browsers hide most response headers from web-page JavaScript unless listed
  //    here. maxAge: browsers may reuse a preflight answer for 10 minutes; the Home Screen app's
  //    custom header (X-QuickChess-Surface) would otherwise cost an extra OPTIONS request before
  //    nearly every call (#106).
  app.use(
    cors((req, done) => {
      const website = isAllowedOrigin(req.headers.origin, undefined);
      done(null, {
        origin: website,
        credentials: website,
        // Retry-After (ours: 503 BOT_BUSY, 429 RATE_LIMITED) and X-Retry-After (better-auth's
        // 429, GitHub issue #5): how long to wait, readable by the website too.
        exposedHeaders: ['X-Request-Id', 'Retry-After', 'X-Retry-After'],
        maxAge: 600,
      });
    }),
  );

  // 5. CSRF — requests that change something must come from an allowed page.
  app.use(checkOrigin);

  // 5b. Apps older than MIN_ANDROID_VERSION → 426 UPGRADE_REQUIRED (GitHub issue #100).
  app.use(checkAppVersion);

  // 5c. better-auth under /api/auth (src/auth/auth.ts, GitHub issue #130): after CORS and the
  //     CSRF check like every route. It sets no size limit of its own, so its bodies are parsed
  //     here first with the same 100 kB limit as everywhere (bigger → 413 PAYLOAD_TOO_LARGE),
  //     and it reads the parsed body. Only JSON and form bodies: the only kinds it accepts.
  //     better-auth then answers every request under /api/auth, its own errors included. The
  //     instance is the active one (getAuth: Postgres, or the tests' own).
  app.use(
    '/api/auth',
    express.json({ limit: BODY_LIMIT }),
    express.urlencoded({ limit: BODY_LIMIT }),
  );
  app.all('/api/auth/*splat', toNodeHandler(getAuth()));

  // 6. JSON bodies only, at most 100 kB.
  app.use(express.json({ limit: BODY_LIMIT }));

  // 7. The routes.
  app.use(router);

  // 8. Nothing matched → 404.  9. Any error → standard error response. (Must be last.)
  app.use(notFound);
  app.use(errorHandler);

  return app;
}
