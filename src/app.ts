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
import { auth as defaultAuth, type Auth } from './auth/auth.js';
import { isAllowedOrigin, isAppOrigin } from './lib/auth/allowed-origins.js';
import { checkAppVersion } from './middlewares/check-app-version.js';
import { checkOrigin } from './middlewares/check-origin.js';
import { errorHandler } from './middlewares/error-handler.js';
import { notFound } from './middlewares/not-found.js';
import { requestContext } from './middlewares/request-context.js';
import { requestLogger } from './middlewares/request-logger.js';
import { router as defaultRouter } from './routes/index.js';

/** The largest request body accepted. */
const BODY_LIMIT = '100kb';

export interface CreateAppOptions {
  /** Tests pass their own routes. */
  router?: Router;
  /** Tests pass a better-auth instance on their own database (tests/db/). */
  auth?: Auth;
}

export function createApp({
  router = defaultRouter,
  auth = defaultAuth,
}: CreateAppOptions = {}): Express {
  const app = express();

  // 1. Request ID + async context — first, so everything below can log with reqId.
  app.use(requestContext);

  // 2. Access log — registered early so it measures the full request duration.
  app.use(requestLogger);

  // 3. Security headers (CSP, HSTS, no-sniff, frameguard, no X-Powered-By, ...).
  app.use(helmet());

  // 4. CORS — which other browser origins may call this API (lib/auth/allowed-origins.ts).
  //    The website (CORS_ORIGINS): with credentials, so it may send the session cookie (fetch
  //    with credentials:'include'). The apps (APP_ORIGINS, GitHub issue #99): without, they use
  //    bearer tokens. exposedHeaders: browsers hide most response headers from web-page
  //    JavaScript unless listed here. maxAge: browsers may reuse a preflight answer for 10
  //    minutes; the apps' custom headers (X-QuickChess-Client, X-QuickChess-Surface) would
  //    otherwise cost an extra OPTIONS request before nearly every call (#106).
  app.use(
    cors((req, done) => {
      const origin = req.headers.origin;
      const website = isAllowedOrigin(origin, undefined);
      done(null, {
        origin: website || isAppOrigin(origin),
        credentials: website,
        exposedHeaders: ['X-Request-Id'],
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
  //     better-auth then answers every request under /api/auth, its own errors included.
  app.use(
    '/api/auth',
    express.json({ limit: BODY_LIMIT }),
    express.urlencoded({ limit: BODY_LIMIT }),
  );
  app.all('/api/auth/*splat', toNodeHandler(auth));

  // 6. JSON bodies only, at most 100 kB.
  app.use(express.json({ limit: BODY_LIMIT }));

  // 7. The routes.
  app.use(router);

  // 8. Nothing matched → 404.  9. Any error → standard error response. (Must be last.)
  app.use(notFound);
  app.use(errorHandler);

  return app;
}
