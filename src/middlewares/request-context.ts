/**
 * Assigns every request an ID and opens its AsyncLocalStorage context.
 * Must be the FIRST middleware, so everything after it (including errors) has the ID.
 *
 * ID source:
 *   - Incoming `X-Request-Id` header, if present AND safe (lets one ID follow a request
 *     across gateway → this API → other services).
 *   - Otherwise a fresh UUID.
 * The ID is echoed back in the `X-Request-Id` response header.
 */
import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import { runWithRequestContext } from '../lib/request-context/index.js';

const HEADER = 'X-Request-Id';

// Headers are attacker-controlled: allow only short, log-safe IDs
// (letters, digits, and . _ : -). Anything else is ignored and replaced.
const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function resolveRequestId(incoming: string | undefined): string {
  return incoming && SAFE_ID.test(incoming) ? incoming : randomUUID();
}

export const requestContext: RequestHandler = (req, res, next) => {
  const requestId = resolveRequestId(req.get(HEADER));
  res.setHeader(HEADER, requestId);
  runWithRequestContext({ requestId }, next);
};
