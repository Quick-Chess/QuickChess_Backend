/**
 * createApp() — builds and returns a fully configured Express application.
 *
 * It does NOT start listening. Keeping "build the app" separate from "run the server" means:
 *   - tests can create the app and send requests to it without opening a port,
 *   - server.ts owns process concerns (port, startup checks, graceful shutdown).
 *
 * MIDDLEWARE ORDER MATTERS — each request flows top to bottom:
 */
import cors from 'cors';
import express, { type Express, type Router } from 'express';
import helmet from 'helmet';
import { env, isProduction } from './config/env.js';
import { errorHandler } from './middlewares/error-handler.js';
import { notFound } from './middlewares/not-found.js';
import { requestContext } from './middlewares/request-context.js';
import { requestLogger } from './middlewares/request-logger.js';
import { router as defaultRouter } from './routes/index.js';

export interface CreateAppOptions {
  /** Override the routes (useful in tests). Defaults to the app's root router. */
  router?: Router;
}

export function createApp({ router = defaultRouter }: CreateAppOptions = {}): Express {
  const app = express();

  // Don't advertise "X-Powered-By: Express" (helmet also does this; explicit is clearer).
  app.disable('x-powered-by');

  // How much to believe X-Forwarded-* headers (affects req.ip, req.secure). See TRUST_PROXY.
  app.set('trust proxy', env.TRUST_PROXY);

  // 1. Request ID + async context — first, so everything below can log with reqId.
  app.use(requestContext);

  // 2. Access log — registered early so it measures the full request duration.
  app.use(requestLogger);

  // 3. Security headers (CSP, HSTS, no-sniff, frameguard, ...).
  app.use(helmet());

  // 4. CORS — which browser origins may call this API.
  //    exposedHeaders: browsers hide most response headers from web-page JavaScript unless
  //    listed here. (Mobile apps aren't affected — this is a browser-only rule.)
  app.use(
    cors({
      origin: resolveCorsOrigin(),
      exposedHeaders: ['X-Request-Id'],
    }),
  );

  // 5. Body parsing — JSON only, with a size cap to block oversized payloads.
  app.use(express.json({ limit: '100kb' }));

  // 6. Application routes.
  app.use(router);

  // 7. Nothing matched → 404.  8. Any error → standard error response. (Must be last.)
  app.use(notFound);
  app.use(errorHandler);

  return app;
}

/** CORS_ORIGINS unset → allow any origin in dev/test, none in production. */
function resolveCorsOrigin(): string[] | boolean {
  const origins = env.CORS_ORIGINS;
  if (!origins || origins.length === 0) return !isProduction;
  if (origins.includes('*')) return true;
  return origins;
}
