/**
 * Which app versions the API still serves (GitHub issue #100). A breaking API change (like
 * issue #86's WebSocket URL) must never leave installed apps silently broken: an app older
 * than MIN_ANDROID_VERSION is told to update instead.
 */
import { env } from '../../config/env.js';
import type { AppClient } from './app-client.js';

/**
 * Compare two "major.minor.patch" versions number by number (so 1.10.0 > 1.9.0):
 * negative if a < b, 0 if equal, positive if a > b.
 */
export function compareVersions(a: string, b: string): number {
  const partsA = a.split('.').map(Number);
  const partsB = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const difference = (partsA[i] ?? 0) - (partsB[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

export interface AppVersionPolicy {
  /** The oldest served version; null: every version is served. */
  minVersion: string | null;
  downloadUrl: string;
}

export function getAndroidVersionPolicy(): AppVersionPolicy {
  return { minVersion: env.MIN_ANDROID_VERSION ?? null, downloadUrl: env.ANDROID_DOWNLOAD_URL };
}

/** The minimum this app is below, or undefined if it is served (websites always are). */
export function findRequiredUpgrade(
  client: AppClient | undefined,
): { minVersion: string; downloadUrl: string } | undefined {
  if (!client) return undefined;
  const { minVersion, downloadUrl } = getAndroidVersionPolicy();
  if (minVersion === null || compareVersions(client.version, minVersion) >= 0) return undefined;
  return { minVersion, downloadUrl };
}
