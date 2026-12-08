/**
 * Catch-all for requests that matched no route. Mounted after all routers.
 * It doesn't respond itself — it throws into the error handler so that
 * 404s use the same response shape and logging as every other error.
 */
import type { RequestHandler } from 'express';
import { NotFoundError } from '../lib/errors/index.js';

export const notFound: RequestHandler = (req, _res, next) => {
  next(new NotFoundError(`Route ${req.method} ${req.path} not found`, { code: 'ROUTE_NOT_FOUND' }));
};
