import { describe, expect, it } from '@jest/globals';
import { POOL_SETTINGS } from '../../../src/db/client.js';

describe('connection pool settings', () => {
  it('test database: at most 3 connections, closed after 10 s unused (Neon can scale to zero)', () => {
    expect(POOL_SETTINGS.test).toEqual({ max: 3, idleTimeoutMillis: 10_000 });
  });

  it('DATABASE_URL (production): unchanged, 10 connections closed after 30 s unused', () => {
    expect(POOL_SETTINGS.configured).toEqual({ max: 10, idleTimeoutMillis: 30_000 });
  });
});
