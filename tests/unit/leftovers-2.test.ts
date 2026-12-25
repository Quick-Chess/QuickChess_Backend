/**
 * More small paths (#120): forgetting players not seen for a week, the database's foreign keys,
 * and the database client's own checks. (Creating the admin:
 * tests/unit/services/default-admin.service.test.ts, #133.)
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { checkDatabaseConnection } from '../../src/db/client.js';
import { accounts, games, moves, sessions, users } from '../../src/db/schema/index.js';
import {
  APP_VERSIONS_WINDOW_MS,
  clearLiveMetrics,
  readPlayerActivity,
  recordPlayerSeen,
} from '../../src/services/insights/live-metrics.js';
import { request } from '../support/request.js';

afterEach(() => {
  clearLiveMetrics();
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

  it('a deleted account keeps its games (unlinked) and loses its sessions and passwords', () => {
    expect(links(games).sort()).toEqual([
      'blackUserId → users.id (set null)',
      'rematchOf → games.id (set null)',
      'whiteUserId → users.id (set null)',
    ]);
    // better-auth's tables (GitHub issue #131): its session hook fires for these deletions only
    // when better-auth deletes them itself, so a deleted user's sockets are not closed by SQL.
    expect(links(sessions)).toEqual(['userId → users.id (cascade)']);
    expect(links(accounts)).toEqual(['userId → users.id (cascade)']);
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
    expect(res.body).toMatchObject({ status: 'ready', engine: expect.any(String) });
  });
});

describe('readiness: the engine (#95)', () => {
  /** /health/ready with a database that answers, bot games on or off, and this engine. */
  async function readyAnswer(botGamesOn: boolean, engineState: 'ready' | 'stopped' | 'default') {
    jest.resetModules();
    const client = await import('../../src/db/client.js');
    jest.unstable_mockModule('../../src/db/client.js', () => ({
      ...client,
      checkDatabaseConnection: async () => {},
    }));
    const { FakeEngine, setEngine } = await import('../../src/engine/index.js');
    const { setBotGamesEnabled } = await import('../../src/services/bots.service.js');
    if (engineState !== 'default') {
      const engine = new FakeEngine();
      if (engineState === 'stopped') await engine.stop();
      setEngine(engine);
    }
    setBotGamesEnabled(botGamesOn);
    const { createApp: freshApp } = await import('../../src/app.js');
    return request(freshApp()).get('/health/ready');
  }

  it('bot games on, the engine ready: its state and version', async () => {
    const res = await readyAnswer(true, 'ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready', engine: 'ready', engineVersion: 'Fake engine' });
  });

  it('the engine can’t run: still 200 (games between people work), engine unavailable', async () => {
    const res = await readyAnswer(true, 'stopped');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ready', engine: 'unavailable' });
  });

  it('bot games off: engine "off", no version', async () => {
    const res = await readyAnswer(false, 'default');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready', engine: 'off', engineVersion: null });
  });
});
