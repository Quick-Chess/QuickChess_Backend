/**
 * Play over HTTP and the WebSocket (GitHub issue #242):
 *   POST /games/play   201: a new search (waiting) or the game it was matched into (active)
 *   the search's page  matched → the active state; expired → closed 4001 "No opponent found";
 *                      its page disconnects → the search is removed at once
 *   anyone else        404 / 4404 for a search, by its id
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { createApp } from '../../../src/app.js';
import { gameManager } from '../../../src/services/game-manager.js';
import { CLOSE_CODES } from '../../../src/websocket/protocol.js';
import {
  attachWebSocketServer,
  type WebSocketServerHandle,
} from '../../../src/websocket/ws-server.js';
import { clearUsers } from '../../support/memory-repositories.js';
import { createTestPlayer, type TestPlayer } from '../../support/players.js';
import { request, TEST_ORIGIN } from '../../support/request.js';

type Message = Record<string, unknown> & { type: string };

let server: Server;
let wsServer: WebSocketServerHandle;
let baseUrl: string;
const sockets: WebSocket[] = [];

beforeAll(async () => {
  server = createServer(createApp());
  wsServer = attachWebSocketServer(server, {});
  server.listen(0);
  await once(server, 'listening');
  baseUrl = `ws://localhost:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const ws of sockets) ws.terminate();
  wsServer.close();
  server.close();
  await once(server, 'close');
});

beforeEach(() => {
  gameManager.clear();
  clearUsers();
});

/** Connect and keep every message; `waitFor` resolves with the first one that matches. */
async function connect(gameId: string, player: TestPlayer) {
  const ws = new WebSocket(`${baseUrl}/ws/games/${gameId}`, {
    origin: TEST_ORIGIN,
    headers: { Cookie: player.cookie },
  });
  sockets.push(ws);
  const received: Message[] = [];
  const waiters: { match: (m: Message) => boolean; resolve: (m: Message) => void }[] = [];
  ws.on('message', (data) => {
    const message = JSON.parse(data.toString()) as Message;
    received.push(message);
    for (const waiter of [...waiters]) {
      if (waiter.match(message)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(message);
      }
    }
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() })),
  );
  await once(ws, 'open');
  return {
    received,
    closed,
    close: () => ws.close(),
    waitFor(match: (m: Message) => boolean): Promise<Message> {
      const found = received.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve) => waiters.push({ match, resolve }));
    },
  };
}

const stateWithStatus = (status: string) => (m: Message) =>
  m.type === 'game_state' && (m.game as { status: string }).status === status;

const play = (player: TestPlayer) =>
  request(server).post('/games/play').set('Cookie', player.cookie).send();

/** Wait until the server has noticed something (a close), up to a second. */
async function eventually(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(check()).toBe(true);
}

describe('POST /games/play', () => {
  it('nobody looking → 201 a search: waiting, public, matchmaking, searchMsLeft, your colour', async () => {
    const alice = await createTestPlayer();

    const res = await play(alice);

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      status: 'waiting',
      visibility: 'public',
      matchmaking: true,
      role: 'player',
      bot: null,
    });
    expect(['white', 'black']).toContain(res.body.yourColor);
    expect(res.body.searchMsLeft).toBeGreaterThan(0);
  });

  it('someone looking → 201 the game, active, the other colour; the searcher’s page gets it', async () => {
    const [alice, bob] = [await createTestPlayer(), await createTestPlayer()];
    const search = await play(alice);
    const alicePage = await connect(search.body.gameId, alice);
    await alicePage.waitFor(stateWithStatus('waiting'));

    const res = await play(bob);

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      gameId: search.body.gameId,
      status: 'active',
      matchmaking: true,
      searchMsLeft: null,
    });
    expect(res.body.yourColor).not.toBe(search.body.yourColor);
    const state = await alicePage.waitFor(stateWithStatus('active'));
    expect((state.game as { searchMsLeft: unknown }).searchMsLeft).toBeNull();
  });

  it('already searching → 409 GAME_IN_PROGRESS with your search', async () => {
    const alice = await createTestPlayer();
    const search = await play(alice);

    const res = await play(alice);

    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'GAME_IN_PROGRESS',
      details: { gameId: search.body.gameId, status: 'waiting' },
    });
  });

  it('not signed in → 401', async () => {
    const res = await request(server).post('/games/play').send();
    expect(res.status).toBe(401);
  });

  it('pressed too often → 429 RATE_LIMITED (20 a minute per player)', async () => {
    const alice = await createTestPlayer();
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) statuses.push((await play(alice)).status);

    expect(statuses.slice(0, 20).every((status) => status !== 429)).toBe(true);
    expect(statuses[20]).toBe(429);
  });
});

describe('the search, over the WebSocket', () => {
  it('no opponent in time → closed with 4001 "No opponent found"; the search is gone', async () => {
    const alice = await createTestPlayer();
    const { gameId } = (await play(alice)).body as { gameId: string };
    const page = await connect(gameId, alice);
    await page.waitFor(stateWithStatus('waiting'));

    // The deadline passes (PLAY_SEARCH_TIMEOUT_MS): the next look at the game removes it.
    gameManager.findGame(gameId)!.searchDeadline = Date.now() - 1;
    expect(gameManager.findGame(gameId)).toBeUndefined();

    expect(await page.closed).toEqual({
      code: CLOSE_CODES.SEARCH_EXPIRED,
      reason: 'No opponent found',
    });
    expect((await play(await createTestPlayer())).body.gameId).not.toBe(gameId);
  });

  it('its page closes → the search is removed at once; the next Play starts a new one', async () => {
    const alice = await createTestPlayer();
    const { gameId } = (await play(alice)).body as { gameId: string };
    const page = await connect(gameId, alice);
    await page.waitFor(stateWithStatus('waiting'));

    page.close();
    await page.closed;
    await eventually(() => gameManager.findGame(gameId) === undefined);

    const next = await play(await createTestPlayer());
    expect(next.body).toMatchObject({ status: 'waiting' });
    expect(next.body.gameId).not.toBe(gameId);
  });

  it('the searcher opens it in another tab: that tab takes over (4410), the search goes on', async () => {
    const [alice, bob] = [await createTestPlayer(), await createTestPlayer()];
    const { gameId } = (await play(alice)).body as { gameId: string };
    const first = await connect(gameId, alice);
    await first.waitFor(stateWithStatus('waiting'));

    const second = await connect(gameId, alice);
    await second.waitFor(stateWithStatus('waiting'));

    expect((await first.closed).code).toBe(CLOSE_CODES.GAME_OPENED_ELSEWHERE);
    expect(gameManager.findGame(gameId)?.status).toBe('waiting'); // never counted as gone
    expect((await play(bob)).body).toMatchObject({ gameId, status: 'active' });
    await second.waitFor(stateWithStatus('active'));
  });

  it('a reload of the searching page (close, then connect again) ends the search: 4404 after', async () => {
    const alice = await createTestPlayer();
    const { gameId } = (await play(alice)).body as { gameId: string };
    const page = await connect(gameId, alice);
    await page.waitFor(stateWithStatus('waiting'));

    page.close();
    await page.closed;
    await eventually(() => gameManager.findGame(gameId) === undefined);
    const again = await connect(gameId, alice);

    expect((await again.closed).code).toBe(CLOSE_CODES.GAME_NOT_FOUND);
    expect((await play(alice)).body).toMatchObject({ status: 'waiting' }); // free to search again
  });

  it('anyone else connecting to a search by its id → closed 4404; GET → 404', async () => {
    const { gameId } = (await play(await createTestPlayer())).body as { gameId: string };
    const carol = await createTestPlayer();

    const page = await connect(gameId, carol);
    expect((await page.closed).code).toBe(CLOSE_CODES.GAME_NOT_FOUND);
    const res = await request(server).get(`/games/${gameId}`).set('Cookie', carol.cookie);
    expect(res.status).toBe(404);
    expect(gameManager.findGame(gameId)?.status).toBe('waiting'); // still searching
  });

  it('once matched, a third person may watch it (a public game)', async () => {
    const [alice, bob, carol] = [
      await createTestPlayer(),
      await createTestPlayer(),
      await createTestPlayer(),
    ];
    const { gameId } = (await play(alice)).body as { gameId: string };
    await play(bob);

    const res = await request(server).get(`/games/${gameId}`).set('Cookie', carol.cookie);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ role: 'spectator', status: 'active', matchmaking: true });
  });
});
