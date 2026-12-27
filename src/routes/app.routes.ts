import { Router } from 'express';
import { getAndroidVersionPolicy } from '../lib/auth/app-version.js';

/** The mobile apps (GitHub issue #100): public, so an app can check before logging in. */
export const appRouter: Router = Router();

/** GET /app/version → { android: { minVersion, latestUrl } } (minVersion null: no minimum) */
appRouter.get('/version', (_req, res) => {
  const { minVersion, downloadUrl } = getAndroidVersionPolicy();
  res.json({ android: { minVersion, latestUrl: downloadUrl } });
});
