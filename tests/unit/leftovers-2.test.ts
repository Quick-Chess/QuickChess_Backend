/**
 * More small paths (#120): refreshing without a cookie, a garbage refresh token, creating an
 * admin, forgetting players not seen for a week, the database's foreign keys, and the database
 * client's own checks.
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { createApp } from '../../src/app.js';
import { checkDatabaseConnection } from '../../src/db/client.js';
import { games, moves, refreshTokens, users } from '../../src/db/schema/index.js';
import { checkLoginPassword } from '../../src/lib/auth/password.js';
import { createAdmin } from '../../src/services/admin-auth.service.js';
import {
  APP_VERSIONS_WINDOW_MS,
  clearLiveMetrics,
  readPlayerActivity,
  recordPlayerSeen,
} from '../../src/services/insights/live-metrics.js';
import { renewTokens } from '../../src/services/refresh-tokens.service.js';
import { clearAdmins, memoryAdminUsersRepository } from '../support/memory-repositories.js';
import { request } from '../support/request.js';

afterEach(() => {
  clearLiveMetrics();
  clearAdmins();
});

describe('auth', () => {
  it('refreshing on the website without a refresh cookie → 401 MISSING_TOKEN', async () => {
    const res = await request(createApp()).post('/auth/refresh');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('MISSING_TOKEN');
  });

  it('a refresh token that is not one of ours → 401 INVALID_TOKEN', async () => {
    await expect(renewTokens('not-a-token')).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_TOKEN',
    });
  });

  it('creating an admin stores a password hash, never the password', async () => {
    await createAdmin({ username: 'root', email: 'root@example.com', password: 'a-long-password' });
    const admin = await memoryAdminUsersRepository.findAdminByLogin('root');
    expect(admin?.passwordHash).not.toBe('a-long-password');
    await expect(checkLoginPassword('a-long-password', admin)).resolves.toBe(admin);
  });
});

describe('players seen', () => {
  it('players not seen for a week are forgotten (the Android versions list)', () => {
    const start = Date.parse('2026-12-01T00:00:00Z');
    recordPlayerSeen('old', { client: 'android', androidVersion: '1.0.1' }, start);
    recordPlayerSeen(
      'new',
      { client: 'android', androidVersion: '1.0.9' },
      start + APP_VERSIONS_WINDOW_MS,
    );
    // The next sighting, over a minute later, prunes those older than the window.
    recordPlayerSeen(
      'new',
      { client: 'android', androidVersion: '1.0.9' },
      start + APP_VERSIONS_WINDOW_MS + 120_000,
    );
    expect(readPlayerActivity(start + APP_VERSIONS_WINDOW_MS + 120_000).androidVersions).toEqual([
      { version: '1.0.9', players: 1 },
    ]);
  });
});

describe('the database schema', () => {
  /** Each foreign key as "column → table.column (on delete)" (TypeScript names; SQL is snake_case). */
  const links = (table: Parameters<typeof getTableConfig>[0]) =>
    getTableConfig(table).foreignKeys.map((fk) => {
      const ref = fk.reference();
      const to = getTableConfig(ref.foreignTable).name;
      return `${ref.columns.map((c) => c.name).join()} → ${to}.${ref.foreignColumns.map((c) => c.name).join()} (${fk.onDelete})`;
    });

  it('a deleted account keeps its games (unlinked) and loses its logins', () => {
    expect(links(games).sort()).toEqual([
      'blackUserId → users.id (set null)',
      'rematchOf → games.id (set null)',
      'whiteUserId → users.id (set null)',
    ]);
    expect(links(refreshTokens)).toEqual(['userId → users.id (cascade)']);
  });

  it('a deleted game takes its moves with it; accounts link to nothing', () => {
    expect(links(moves)).toEqual(['gameId → games.id (cascade)']);
    expect(links(users)).toEqual([]);
  });
});

describe('the database client', () => {
  // Tests point DATABASE_URL at a closed local port: every connection is refused at once.
  it('an unreachable database fails the check', async () => {
    await expect(checkDatabaseConnection()).rejects.toThrow();
  });

  it('with a time limit: the refusal (or the limit) fails the check', async () => {
    await expect(checkDatabaseConnection(1)).rejects.toThrow();
  });
});

describe('readiness', () => {
  it('a database that answers → 200 ready', async () => {
    jest.resetModules();
    const client = await import('../../src/db/client.js');
    jest.unstable_mockModule('../../src/db/client.js', () => ({
      ...client,
      checkDatabaseConnection: async () => {},
    }));
    const { createApp: freshApp } = await import('../../src/app.js');
    const res = await request(freshApp()).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready' });
  });
});
