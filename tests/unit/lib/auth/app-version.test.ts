/** Version comparison and the minimum (GitHub issue #100). setup-env: MIN_ANDROID_VERSION=1.9.0. */
import { describe, expect, it } from '@jest/globals';
import { compareVersions, findRequiredUpgrade } from '../../../../src/lib/auth/app-version.js';

describe('compareVersions', () => {
  it.each([
    ['1.10.0', '1.9.0', 1],
    ['1.9.0', '1.10.0', -1],
    ['2.0.0', '1.99.99', 1],
    ['1.2.3', '1.2.3', 0],
    ['1.2.10', '1.2.9', 1],
    ['0.1.57', '0.2.0', -1],
  ])('%s vs %s → %i', (a, b, sign) => {
    expect(Math.sign(compareVersions(a, b))).toBe(sign);
  });
});

describe('findRequiredUpgrade', () => {
  it('websites → never', () => {
    expect(findRequiredUpgrade(undefined)).toBeUndefined();
  });

  it('below the minimum → the minimum and the link; at or above → undefined', () => {
    expect(findRequiredUpgrade({ platform: 'android', version: '1.8.0' })).toEqual({
      minVersion: '1.9.0',
      downloadUrl: expect.stringMatching(/^https:\/\//),
    });
    expect(findRequiredUpgrade({ platform: 'android', version: '1.9.0' })).toBeUndefined();
    expect(findRequiredUpgrade({ platform: 'android', version: '1.10.0' })).toBeUndefined();
  });
});
