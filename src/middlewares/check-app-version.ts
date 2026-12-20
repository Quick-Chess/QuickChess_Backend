/**
 * Apps older than the minimum version get 426 UPGRADE_REQUIRED { minVersion, downloadUrl } on
 * every request (GitHub issue #100), before anything else happens. Websites (no
 * X-QuickChess-Client header) are never affected.
 *
 * Not checked: GET /app/version (the app asks it what the minimum is) and /health.
 */
import type { RequestHandler } from 'express';
import { CLIENT_HEADER, readAppClient } from '../lib/auth/app-client.js';
import { findRequiredUpgrade } from '../lib/auth/app-version.js';
import { UpgradeRequiredError } from '../lib/errors/index.js';

const UNCHECKED_PATHS = ['/app/version', '/health'];

export const checkAppVersion: RequestHandler = (req, _res, next) => {
  if (UNCHECKED_PATHS.some((path) => req.path === path || req.path.startsWith(`${path}/`))) {
    return next();
  }
  const upgrade = findRequiredUpgrade(readAppClient(req.headers[CLIENT_HEADER]));
  if (upgrade) throw new UpgradeRequiredError(upgrade);
  next();
};
