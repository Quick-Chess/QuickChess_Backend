/**
 * Deleting an account (GitHub issue #17): better-auth's POST /api/auth/delete-user with our checks
 * and steps in its beforeDelete and afterDelete (auth.ts, services/account-deletion.service.ts).
 *
 *   refused     an admin (403 ADMIN_CANNOT_BE_DELETED); any game in memory, waiting, being
 *               played (against a person or the computer) or finished and still being saved
 *               (409 GAME_IN_PROGRESS, #232); any open WebSocket connection, e.g. watching a game
 *               (409 CONNECTED_TO_GAME, #216), also when it opens while the deletion runs
 *   no password a session of any age may delete (SESSION.freshAge 0)
 *   deleted     the account and its sessions, the cookies cleared; before that its saved games
 *               against the computer are deleted; its games against people stay as they are (#232)
 *   a step fails deleting the computer games: an error, nothing else changed; better-auth's user
 *               delete: the account stays without its computer games, a retry completes it
 *
 * better-auth and the repositories run in memory. The database's own part (the user ids cleared
 * by `on delete set null`, the cascades) is in tests/db/account-deletion.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Response } from 'supertest';
import { createApp } from '../../../src/app.js';
import { resolveBotStrength } from '../../../src/engine/index.js';
import { setLogListener, type LogDetails } from '../../../src/lib/logger/index.js';
import {
  getGamesRepository,
  setGamesRepository,
} from '../../../src/repositories/games.repository.js';
import { gameManager, waitForGameSaves } from '../../../src/services/game-manager.js';
import { connectionsBySocket, type Connection } from '../../../src/websocket/connections.js';
import type { MessageRateLimiter } from '../../../src/websocket/message-rate-limiter.js';
import type { WebSocket } from 'ws';
import { onSessionEnded, type EndedSession } from '../../../src/services/session-events.js';
import { DAY_MS, moveClockBy } from '../../support/clock.js';
import { finishedGame } from '../../support/db-rows.js';
import {
  clearSavedGames,
  memoryGamesRepository,
  savedGames,
} from '../../support/memory-repositories.js';
import { createTestAdmin, createTestPlayer, type TestPlayer } from '../../support/players.js';
import { request } from '../../support/request.js';
import {
  authStore,
  clearUsers,
  storedSessions,
  storedUsers,
  testAuth,
} from '../../support/test-auth.js';

jest.setTimeout(20_000);

const app = createApp();

beforeEach(() => {
  clearUsers();
  gameManager.clear();
  clearSavedGames();
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  setGamesRepository(memoryGamesRepository);
  setLogListener(undefined);
  gameManager.clear();
  connectionsBySocket.clear();
});

/**
 * An accepted WebSocket connection of this player, as ws-server.ts keeps it (#216: deletion looks
 * in connectionsBySocket). No real socket: the deletion only reads the map.
 */
function openConnectionOf(player: TestPlayer, role: 'player' | 'spectator', gameId = 'ABCDEFGH') {
  const connection: Connection = {
    id: 'test',
    socket: {} as WebSocket,
    gameId,
    ip: undefined,
    player: { playerId: player.playerId, name: player.name },
    role,
    isAlive: true,
    rateLimiter: {} as MessageRateLimiter,
  };
  connectionsBySocket.set(connection.socket, connection);
  return connection;
}

const deleteAccount = (player: TestPlayer) =>
  request(app).post('/api/auth/delete-user').set('Cookie', player.cookie).send({});

const accountExists = (player: TestPlayer) =>
  storedUsers().some((user) => user.id === player.playerId);

/** Set-Cookie headers of a response. */
const setCookies = (res: Response): string[] =>
  ([] as string[]).concat(res.headers['set-cookie'] ?? []);

/** A game against the computer for `player`, through the service (no engine needed). */
function startBotGame(player: TestPlayer) {
  const strength = resolveBotStrength(
    { level: 1 },
    { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 },
  );
  return gameManager.createBotGame(
    { playerId: player.playerId, name: player.name },
    'white',
    strength,
    null,
  );
}

describe('POST /api/auth/delete-user: deleted', () => {
  it('with an empty body (no password): 200, the account and its sessions gone, cookies cleared', async () => {
    const alice = await createTestPlayer('alice');
    const bob = await createTestPlayer('bob');

    const res = await deleteAccount(alice);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: 'User deleted' });
    expect(accountExists(alice)).toBe(false);
    expect(storedSessions().some((s) => s.userId === alice.playerId)).toBe(false);
    expect(setCookies(res).some((c) => /^qc\.session_token=;.*Max-Age=0/.test(c))).toBe(true);
    // Only that account.
    expect(accountExists(bob)).toBe(true);
    await request(app).get('/me').set('Cookie', bob.cookie).expect(200);
  });

  it('a session signed in two days ago may still delete (freshAge 0: no "sign in again")', async () => {
    const alice = await createTestPlayer('alice');
    moveClockBy(2 * DAY_MS);

    const res = await deleteAccount(alice);

    expect(res.status).toBe(200);
    expect(accountExists(alice)).toBe(false);
  });

  it('its sessions end with the reason account_deleted (no WebSocket is open: #216 refuses it first)', async () => {
    const alice = await createTestPlayer('alice');
    const ended: EndedSession[] = [];
    const stop = onSessionEnded((session) => ended.push(session));

    await deleteAccount(alice).expect(200);
    stop();

    expect(ended).toEqual([
      { userId: alice.playerId, sessionId: alice.sessionId, reason: 'account_deleted' },
    ]);
  });

  it('its saved games: against the computer deleted, against people kept as they are (#232)', async () => {
    const alice = await createTestPlayer('alice');
    const bob = await createTestPlayer('bob');
    const carol = await createTestPlayer('carol');
    const me = { id: alice.playerId, name: 'alice' };
    const repo = getGamesRepository();
    const asWhite = finishedGame(me, { id: bob.playerId, name: 'bob' }, { visibility: 'public' });
    const asBlack = finishedGame({ id: carol.playerId, name: 'carol' }, me);
    const againstBot = finishedGame(me, { id: null, name: 'Pip · Level 1' }, { botColor: 'black' });
    const notHers = finishedGame(
      { id: bob.playerId, name: 'bob' },
      { id: carol.playerId, name: 'carol' },
    );
    for (const row of [asWhite, asBlack, againstBot, notHers]) {
      await repo.insertFinishedGame(row, []);
    }

    await deleteAccount(alice).expect(200);

    const byId = new Map(savedGames().map(({ game }) => [game.id, game]));
    expect(byId.has(againstBot.id)).toBe(false);
    expect(byId.get(asWhite.id)).toMatchObject({
      whiteName: 'alice',
      blackName: 'bob',
      visibility: 'public',
    });
    expect(byId.get(asBlack.id)).toMatchObject({ whiteName: 'carol', blackName: 'alice' });
    expect(byId.get(notHers.id)).toMatchObject({ whiteName: 'bob', blackName: 'carol' });
  });

  it('a finished game still being saved → 409 GAME_IN_PROGRESS (finished); once saved it deletes (#232)', async () => {
    const alice = await createTestPlayer('alice');
    const bob = await createTestPlayer('bob');
    // Saves wait for the gate: the game is finished, still in memory, its row not written yet.
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => (openGate = resolve));
    setGamesRepository({
      ...memoryGamesRepository,
      insertFinishedGame: async (game, moves) => {
        await gate;
        await memoryGamesRepository.insertFinishedGame(game, moves);
      },
    });
    const game = gameManager.createGame(alice, 'white');
    gameManager.joinAsPlayer(game.gameId, bob);
    gameManager.resign(game.gameId, bob.playerId);

    const refused = await deleteAccount(alice);

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'GAME_IN_PROGRESS',
      details: { gameId: game.gameId, status: 'finished' },
    });
    expect(accountExists(alice)).toBe(true);

    openGate();
    await waitForGameSaves();
    await deleteAccount(alice).expect(200);
    expect(savedGames().find((s) => s.game.id === game.gameId)?.game).toMatchObject({
      whiteName: 'alice',
      blackName: 'bob',
    });
  });

  it('logs "account deleted" with the user id only', async () => {
    const alice = await createTestPlayer('alice');
    const logged: LogDetails[] = [];
    setLogListener((entry) => logged.push(entry.details));

    await deleteAccount(alice).expect(200);

    const entry = logged.find((details) => details.message === 'account deleted');
    expect(entry?.service).toBe('auth');
    expect(JSON.stringify(entry)).toContain(alice.playerId);
    expect(JSON.stringify(entry)).not.toContain('alice@example.com');
  });

  it('the username and email can be used again by a new sign-up', async () => {
    const alice = await createTestPlayer('alice');
    await deleteAccount(alice).expect(200);

    const res = await request(app).post('/api/auth/sign-up/email').send({
      username: 'alice',
      name: 'alice',
      email: 'alice@example.com',
      password: 'password123',
    });

    expect(res.status).toBe(200);
  });
});

describe('POST /api/auth/delete-user: when a step fails (PR #214 review, #232)', () => {
  /** Alice's saved games: one against Bob (she is white), one against the computer. */
  async function saveAlicesGames(alice: TestPlayer, bob: TestPlayer) {
    const me = { id: alice.playerId, name: 'alice' };
    const againstBob = finishedGame(me, { id: bob.playerId, name: 'bob' });
    const againstBot = finishedGame(me, { id: null, name: 'Pip · Level 1' }, { botColor: 'black' });
    await getGamesRepository().insertFinishedGame(againstBob, []);
    await getGamesRepository().insertFinishedGame(againstBot, []);
    return { againstBob, againstBot };
  }

  it("better-auth's user delete fails after beforeDelete: the account stays without its computer games; a retry deletes", async () => {
    const alice = await createTestPlayer('alice');
    const bob = await createTestPlayer('bob');
    const { againstBob, againstBot } = await saveAlicesGames(alice, bob);
    const { internalAdapter } = await testAuth.$context;
    jest
      .spyOn(internalAdapter, 'deleteUser')
      .mockRejectedValueOnce(new Error('the database went away'));
    const ended: EndedSession[] = [];
    const stop = onSessionEnded((session) => ended.push(session));

    const failed = await deleteAccount(alice);

    expect(failed.status).toBe(500);
    // The account and its session stay; its computer game is gone already (beforeDelete, #232).
    expect(accountExists(alice)).toBe(true);
    expect(storedSessions().some((s) => s.id === alice.sessionId)).toBe(true);
    expect(ended).toEqual([]);
    await request(app).get('/me').set('Cookie', alice.cookie).expect(200);
    const byId = new Map(savedGames().map(({ game }) => [game.id, game]));
    expect(byId.has(againstBot.id)).toBe(false);
    expect(byId.get(againstBob.id)).toMatchObject({ whiteName: 'alice', blackName: 'bob' });

    // The next attempt goes through.
    await deleteAccount(alice).expect(200);
    stop();
    expect(accountExists(alice)).toBe(false);
    expect(ended.map((session) => session.reason)).toEqual(['account_deleted']);
    expect(savedGames().find(({ game }) => game.id === againstBob.id)?.game.whiteName).toBe(
      'alice',
    );
  });

  it('the computer games go before the account row; the games against people never change', async () => {
    const alice = await createTestPlayer('alice');
    const bob = await createTestPlayer('bob');
    const { againstBob } = await saveAlicesGames(alice, bob);
    // What the saved games looked like when better-auth deleted the user.
    let seenAtDelete: string[] = [];
    const { internalAdapter } = await testAuth.$context;
    const deleteUser = internalAdapter.deleteUser.bind(internalAdapter);
    jest.spyOn(internalAdapter, 'deleteUser').mockImplementationOnce(async (userId) => {
      seenAtDelete = savedGames().map(({ game }) => `${game.id}:${game.whiteName}`);
      return deleteUser(userId);
    });

    await deleteAccount(alice).expect(200);

    expect(seenAtDelete).toEqual([`${againstBob.id}:alice`]);
    expect(savedGames().map(({ game }) => `${game.id}:${game.whiteName}`)).toEqual([
      `${againstBob.id}:alice`,
    ]);
  });

  it('deleting the computer games fails: an error; the account and every game stay', async () => {
    const alice = await createTestPlayer('alice');
    const bob = await createTestPlayer('bob');
    const { againstBob, againstBot } = await saveAlicesGames(alice, bob);
    setGamesRepository({
      ...memoryGamesRepository,
      deleteBotGamesOf: async () => {
        throw new Error('the database went away');
      },
    });

    const res = await deleteAccount(alice);

    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(accountExists(alice)).toBe(true);
    const ids = savedGames().map(({ game }) => game.id);
    expect(ids).toEqual(expect.arrayContaining([againstBob.id, againstBot.id]));
    await request(app).get('/me').set('Cookie', alice.cookie).expect(200);
  });

  it('a session ended while its user still exists keeps the reason "ended", not account_deleted', async () => {
    const alice = await createTestPlayer('alice');
    const ended: EndedSession[] = [];
    const stop = onSessionEnded((session) => ended.push(session));

    const token = String(authStore.session.find((row) => row.id === alice.sessionId)?.token);
    const { internalAdapter } = await testAuth.$context;
    await internalAdapter.deleteSession(token);
    stop();

    expect(ended).toEqual([
      { userId: alice.playerId, sessionId: alice.sessionId, reason: 'ended' },
    ]);
  });
});

describe('POST /api/auth/delete-user: refused (nothing deleted, still signed in)', () => {
  async function expectRefused(player: TestPlayer, status: number, body: object) {
    const res = await deleteAccount(player);
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject(body);
    expect(accountExists(player)).toBe(true);
    await request(app).get('/me').set('Cookie', player.cookie).expect(200);
  }

  it('an admin → 403 ADMIN_CANNOT_BE_DELETED (the default admin would come back at the next start)', async () => {
    const admin = await createTestAdmin();
    await expectRefused(admin, 403, {
      code: 'ADMIN_CANNOT_BE_DELETED',
      message: "Admin accounts can't be deleted",
    });
  });

  it('a waiting game → 409 GAME_IN_PROGRESS with the game; the game is not cancelled', async () => {
    const alice = await createTestPlayer('alice');
    const game = gameManager.createGame(alice, 'white');

    await expectRefused(alice, 409, {
      code: 'GAME_IN_PROGRESS',
      details: { gameId: game.gameId, status: 'waiting' },
    });
    const current = await request(app).get('/me/game').set('Cookie', alice.cookie);
    expect(current.body?.gameId).toBe(game.gameId);
  });

  it('a game being played against a person → 409 GAME_IN_PROGRESS, for either player', async () => {
    const alice = await createTestPlayer('alice');
    const bob = await createTestPlayer('bob');
    const game = gameManager.createGame(alice, 'white');
    gameManager.joinAsPlayer(game.gameId, bob);

    for (const player of [alice, bob]) {
      await expectRefused(player, 409, {
        code: 'GAME_IN_PROGRESS',
        details: { gameId: game.gameId, status: 'active' },
      });
    }
  });

  it('a game against the computer → 409 GAME_IN_PROGRESS', async () => {
    const alice = await createTestPlayer('alice');
    const game = startBotGame(alice);

    await expectRefused(alice, 409, {
      code: 'GAME_IN_PROGRESS',
      details: { gameId: game.gameId, status: 'active' },
    });
  });

  it('once the game is over, the account can be deleted', async () => {
    const alice = await createTestPlayer('alice');
    const bob = await createTestPlayer('bob');
    const game = gameManager.createGame(alice, 'white');
    gameManager.joinAsPlayer(game.gameId, bob);
    await deleteAccount(alice).expect(409);

    gameManager.resign(game.gameId, alice.playerId);
    await waitForGameSaves();

    await deleteAccount(alice).expect(200);
  });

  it('an open WebSocket connection, e.g. watching a game → 409 CONNECTED_TO_GAME with it (#216)', async () => {
    const carol = await createTestPlayer('carol');
    openConnectionOf(carol, 'spectator');

    await expectRefused(carol, 409, {
      code: 'CONNECTED_TO_GAME',
      message: 'You have a game open: leave the game page before deleting your account',
      details: { gameId: 'ABCDEFGH', role: 'spectator' },
    });
  });

  it('after the connection closes, the same request deletes the account (#216)', async () => {
    const carol = await createTestPlayer('carol');
    const connection = openConnectionOf(carol, 'spectator');
    await deleteAccount(carol).expect(409);

    connectionsBySocket.delete(connection.socket);

    await deleteAccount(carol).expect(200);
    expect(accountExists(carol)).toBe(false);
  });

  it('a connection opened while the deletion runs refuses it too: checked again last (#216)', async () => {
    const carol = await createTestPlayer('carol');
    const repository = getGamesRepository();
    const deleteBotGamesOf = repository.deleteBotGamesOf.bind(repository);
    // Between the first check and the row's deletion (while the computer games are deleted).
    jest.spyOn(repository, 'deleteBotGamesOf').mockImplementation(async (userId) => {
      openConnectionOf(carol, 'spectator');
      return deleteBotGamesOf(userId);
    });

    await expectRefused(carol, 409, { code: 'CONNECTED_TO_GAME' });
  });

  it('without a session → 401', async () => {
    const res = await request(app).post('/api/auth/delete-user').send({});
    expect(res.status).toBe(401);
  });
});

describe('a copied cookie after the deletion (#215: the 5-minute cookie cache)', () => {
  /** The session cookie plus the cache cookie (qc.session_data) a request hands back. */
  async function cookieWithCache(player: TestPlayer): Promise<string> {
    const res = await request(app).get('/me').set('Cookie', player.cookie).expect(200);
    const cache = setCookies(res).find((c) => c.startsWith('qc.session_data='));
    expect(cache).toBeDefined();
    return `${player.cookie}; ${cache!.split(';')[0]}`;
  }

  it("can't start a game: POST /games and POST /games/bot → 401 MISSING_TOKEN, nothing in memory", async () => {
    const alice = await createTestPlayer('alice');
    const copied = await cookieWithCache(alice);
    await deleteAccount(alice).expect(200);

    // The cache still answers other requests for up to 5 minutes: that is the gap starting a game
    // closes by reading the database.
    await request(app).get('/me').set('Cookie', copied).expect(200);

    const created = await request(app).post('/games').set('Cookie', copied).send({});
    expect(created.status).toBe(401);
    expect(created.body.error.code).toBe('MISSING_TOKEN');
    const bot = await request(app).post('/games/bot').set('Cookie', copied).send({ level: 1 });
    expect(bot.status).toBe(401);
    expect(bot.body.error.code).toBe('MISSING_TOKEN');
    expect(gameManager.findGameInMemoryOf(alice.playerId)).toBeUndefined();
  });

  it('a live account with the cache cookie still starts a game', async () => {
    const bob = await createTestPlayer('bob');
    const copied = await cookieWithCache(bob);
    const res = await request(app).post('/games').set('Cookie', copied).send({});
    expect(res.status).toBe(201);
    expect(gameManager.findGameInMemoryOf(bob.playerId)).toBeDefined();
  });
});

describe('/api/auth/delete-user/callback (deletion confirmed by email)', () => {
  it('is switched off: even a valid deletion token deletes nothing (no email is sent)', async () => {
    const alice = await createTestPlayer('alice');
    // The token better-auth would have emailed (identifier "delete-account-<token>", value = the
    // user id): with the route on, opening the link deletes the account.
    const now = new Date();
    authStore.verification.push({
      id: 'delete-token',
      identifier: 'delete-account-abc123',
      value: alice.playerId,
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
      createdAt: now,
      updatedAt: now,
    });

    const res = await request(app)
      .get('/api/auth/delete-user/callback?token=abc123')
      .set('Cookie', alice.cookie);

    expect(res.status).toBe(404);
    expect(accountExists(alice)).toBe(true);
  });
});
