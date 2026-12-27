/**
 * The WebSocket server, tested with a REAL port and real WebSocket clients
 * (unlike the HTTP tests, a WebSocket needs an actual network connection).
 *
 * One connection = one player's seat in one game: clients connect to /ws/games/<gameId>
 * (GitHub issue #86).
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { request, TEST_ORIGIN } from '../../support/request.js';
import { takeSeat } from '../../support/join.js';
import { WebSocket } from 'ws';
import { createApp } from '../../../src/app.js';
import { setLogListener, type LogDetails } from '../../../src/lib/logger/index.js';
import { CLOSE_CODES } from '../../../src/websocket/protocol.js';
import {
  attachWebSocketServer,
  type WebSocketServerHandle,
} from '../../../src/websocket/ws-server.js';
import { clearUsers, memoryGamesRepository } from '../../support/memory-repositories.js';
import { createSessionFor, storedSessions, testAuth } from '../../support/test-auth.js';
import { DAY_MS, moveClockBy } from '../../support/clock.js';
import { createTestAdmin, createTestPlayer, type TestPlayer } from '../../support/players.js';
import { gameManager, WAITING_GAME_TTL_MS } from '../../../src/services/game-manager.js';

let server: Server;
let wsServer: WebSocketServerHandle;
/** ws://localhost:<port>, without a path. */
let baseUrl: string;
const openClients: WebSocket[] = [];

/** A well-formed game id that no game has. */
const UNKNOWN_GAME_ID = 'ABCDEFGH';

beforeAll(async () => {
  server = createServer(createApp());
  wsServer = attachWebSocketServer(server);
  server.listen(0); // 0 = any free port
  await once(server, 'listening');
  baseUrl = `ws://localhost:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const ws of openClients) ws.terminate();
  wsServer.close();
  server.close();
  await once(server, 'close');
});

beforeEach(() => {
  gameManager.clear();
  clearUsers();
});

// ── helpers ──────────────────────────────────────────────────────────────────

type Message = Record<string, unknown> & { type: string };

interface TestClient {
  ws: WebSocket;
  send(message: unknown): void;
  /** The next message from the server, except presence messages (waits if none arrived yet). */
  next(): Promise<Message>;
  /** The next 'opponent_presence' message (kept apart so they don't disturb next()). */
  nextPresence(): Promise<Message>;
  /** How many presence messages arrived that nobody has read yet. */
  unreadPresence(): number;
  /** The next 'presence' message (both players, #220), kept apart like 'opponent_presence'. */
  nextPlayersPresence(): Promise<Message>;
  /** Resolves when the server closes the connection. */
  closed: Promise<{ code: number; reason: string }>;
}

/** A message queue: messages can arrive before the test asks for them. */
function messageQueue() {
  const queue: Message[] = [];
  const waiting: ((message: Message) => void)[] = [];
  return {
    push(message: Message) {
      const waiter = waiting.shift();
      if (waiter) waiter(message);
      else queue.push(message);
    },
    next(): Promise<Message> {
      const queued = queue.shift();
      return queued ? Promise.resolve(queued) : new Promise((resolve) => waiting.push(resolve));
    },
    size: () => queue.length,
  };
}

/**
 * Connect to this game with this session cookie (none: like a browser that isn't logged in),
 * plus any other request headers (e.g. X-Forwarded-For, as nginx sends it).
 */
async function connect(
  gameId: string,
  cookie?: string,
  base = baseUrl,
  headers: Record<string, string> = {},
): Promise<TestClient> {
  const ws = new WebSocket(`${base}/ws/games/${gameId}`, {
    origin: TEST_ORIGIN,
    headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) },
  });
  openClients.push(ws);

  const main = messageQueue();
  const presence = messageQueue();
  const playersPresence = messageQueue();
  ws.on('message', (data) => {
    const message = JSON.parse(data.toString()) as Message;
    if (message.type === 'opponent_presence') presence.push(message);
    else if (message.type === 'presence') playersPresence.push(message);
    else main.push(message);
  });

  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });

  await once(ws, 'open');
  return {
    ws,
    send: (message) => ws.send(typeof message === 'string' ? message : JSON.stringify(message)),
    next: main.next,
    nextPresence: presence.next,
    unreadPresence: presence.size,
    nextPlayersPresence: playersPresence.next,
    closed,
  };
}

/**
 * A connection request the server refuses before the upgrade: the error `ws` reports, e.g.
 * "Unexpected server response: 404".
 */
async function readRefusal(path: string, origin = TEST_ORIGIN): Promise<string> {
  const ws = new WebSocket(baseUrl + path, { origin });
  const [error] = (await once(ws, 'error')) as [Error];
  return error.message;
}

/** A connection to this game whose session and seat were accepted ('authenticated' read). */
async function authenticatedClient(player: TestPlayer, gameId: string): Promise<TestClient> {
  const client = await connect(gameId, player.cookie);
  expect((await client.next()).type).toBe('authenticated');
  return client;
}

/** authenticatedClient, plus the first 'game_state' read (presence messages left unread). */
async function enterGame(player: TestPlayer, gameId: string): Promise<TestClient> {
  const client = await authenticatedClient(player, gameId);
  expect((await client.next()).type).toBe('game_state');
  return client;
}

async function createGame(player: TestPlayer, color: 'white' | 'black'): Promise<string> {
  const res = await request(server).post('/games').set('Cookie', player.cookie).send({ color });
  return res.body.gameId;
}

/**
 * A player connected to their own new waiting game, every setup message read. For tests that
 * need a connection but not a game in progress.
 */
async function connectToOwnGame(player?: TestPlayer) {
  const owner = player ?? (await createTestPlayer());
  const gameId = await createGame(owner, 'white');
  const client = await enterGame(owner, gameId);
  expect(await client.nextPresence()).toEqual({ type: 'opponent_presence', connected: false });
  return { client, gameId, player: owner };
}

const GAME_ENDED = { code: CLOSE_CODES.GAME_ENDED, reason: 'Game ended' };
const TAKEN_OVER = {
  code: CLOSE_CODES.GAME_OPENED_ELSEWHERE,
  reason: 'Game opened on another device',
};

// ── tests ────────────────────────────────────────────────────────────────────

describe('authentication (the session cookie)', () => {
  it('a valid cookie → "authenticated" with the player (no id or token in it)', async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, 'white');

    const client = await connect(gameId, alice.cookie);

    expect(await client.next()).toEqual({ type: 'authenticated', player: { name: alice.name } });
  });

  it('no cookie → connection closed with 4401 (before the game is looked up)', async () => {
    const client = await connect(UNKNOWN_GAME_ID);

    expect(await client.closed).toEqual({ code: CLOSE_CODES.AUTH_FAILED, reason: 'Not logged in' });
  });

  it('an unknown session → connection closed with 4401', async () => {
    const client = await connect(UNKNOWN_GAME_ID, 'qc.session_token=unknown.signature');

    expect(await client.closed).toEqual({ code: CLOSE_CODES.AUTH_FAILED, reason: 'Not logged in' });
  });

  it('a changed session cookie → 4401', async () => {
    const alice = await createTestPlayer();

    const client = await connect(UNKNOWN_GAME_ID, `${alice.cookie.slice(0, -3)}xyz`);

    expect((await client.closed).code).toBe(CLOSE_CODES.AUTH_FAILED);
  });

  it('a session past its 7 days → 4401 (GitHub issue #131)', async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, 'white');

    moveClockBy(7 * DAY_MS + 1_000);
    const client = await connect(gameId, alice.cookie);

    expect((await client.closed).code).toBe(CLOSE_CODES.AUTH_FAILED);
    jest.useRealTimers();
  });

  it('the session is read from the database, not the 5-minute cache cookie', async () => {
    // A copied cache cookie must not open a socket for a session that has ended.
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, 'white');
    const fresh = await request(server)
      .get('/api/auth/get-session?disableCookieCache=true')
      .set('Cookie', alice.cookie);
    const cacheCookie = ([] as string[])
      .concat(fresh.headers['set-cookie'] ?? [])
      .map((cookie) => cookie.split(';')[0]!)
      .find((pair) => pair.startsWith('qc.session_data='))!;
    const context = await testAuth.$context;
    await context.internalAdapter.deleteUserSessions(alice.playerId);

    const client = await connect(gameId, `${alice.cookie}; ${cacheCookie}`);

    expect((await client.closed).code).toBe(CLOSE_CODES.AUTH_FAILED);
  });
});

describe('connecting to a game (GitHub issue #86)', () => {
  it('the creator connects and sends nothing → authenticated, game_state, opponent_presence', async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, 'black');

    const client = await connect(gameId, alice.cookie);

    expect(await client.next()).toEqual({ type: 'authenticated', player: { name: alice.name } });
    expect(await client.next()).toMatchObject({
      type: 'game_state',
      yourColor: 'black',
      game: { gameId, status: 'waiting', white: null },
    });
    expect(await client.nextPresence()).toEqual({ type: 'opponent_presence', connected: false });
  });

  it('any URL but /ws/games/<well-formed game id> → HTTP 404, no connection', async () => {
    const paths = [
      '/ws',
      '/ws/games',
      '/ws/games/',
      '/ws/games/abc',
      '/ws/games/ABCDEFG0', // 0 is not in the id alphabet
      `/ws/games/${UNKNOWN_GAME_ID}/x`,
      '/other',
    ];
    for (const path of paths) {
      expect(await readRefusal(path)).toBe('Unexpected server response: 404');
    }
  });

  it('a page from another site → HTTP 403, no connection', async () => {
    expect(await readRefusal(`/ws/games/${UNKNOWN_GAME_ID}`, 'https://evil.example')).toBe(
      'Unexpected server response: 403',
    );
  });

  it('unknown game → closed with 4404', async () => {
    const alice = await createTestPlayer();

    const client = await connect(UNKNOWN_GAME_ID, alice.cookie);

    expect(await client.closed).toEqual({
      code: CLOSE_CODES.GAME_NOT_FOUND,
      reason: 'Game not found',
    });
  });

  it('a game that was removed (cancelled) → 4404', async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, 'white');
    await request(server).delete(`/games/${gameId}`).set('Cookie', alice.cookie).expect(204);

    const client = await connect(gameId, alice.cookie);

    expect((await client.closed).code).toBe(CLOSE_CODES.GAME_NOT_FOUND);
  });

  it("someone else's private game being played → 4403 GAME_PRIVATE (#201); nothing of it is sent", async () => {
    const mallory = await createTestPlayer();
    const { gameId: playedId } = await playingPair();

    const client = await connect(playedId, mallory.cookie);
    const received: unknown[] = [];
    client.ws.on('message', (data) => received.push(data));

    expect(await client.closed).toEqual({
      code: CLOSE_CODES.GAME_PRIVATE,
      reason: 'This game is private',
    });
    expect(received).toEqual([]);
  });

  it("'enter_game' is no longer a message → INVALID_MESSAGE", async () => {
    const { client, gameId } = await connectToOwnGame();

    client.send({ type: 'enter_game', gameId });

    expect(await client.next()).toMatchObject({ type: 'error', code: 'INVALID_MESSAGE' });
  });

  it("a leftover gameId in a message is ignored: actions are on the connection's game", async () => {
    const { gameId, white, alice } = await playingPair();
    const otherGameId = await createGame(alice, 'white');

    white.send({ type: 'move', gameId: otherGameId, from: 'e2', to: 'e4' });

    expect(await white.next()).toMatchObject({
      type: 'game_state',
      game: { gameId, moves: [{ san: 'e4' }] },
    });
  });
});

describe('bad messages after authentication', () => {
  it('invalid JSON → error INVALID_MESSAGE, connection stays open', async () => {
    const { client } = await connectToOwnGame();

    client.send('this is not json');

    expect(await client.next()).toMatchObject({ type: 'error', code: 'INVALID_MESSAGE' });
    expect(client.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('unknown type → error INVALID_MESSAGE with details', async () => {
    const { client } = await connectToOwnGame();

    client.send({ type: 'dance' });

    expect(await client.next()).toMatchObject({
      type: 'error',
      code: 'INVALID_MESSAGE',
      details: [expect.objectContaining({ path: 'type' })],
    });
  });
});

describe('live updates', () => {
  it('the creator is told when the opponent joins', async () => {
    const alice = await createTestPlayer();
    const bob = await createTestPlayer();
    const gameId = await createGame(alice, 'white');
    const aliceClient = await enterGame(alice, gameId); // waiting

    // Bob joins on his own connection (#222); Alice's open WebSocket receives the new state.
    const bobClient = await authenticatedClient(bob, gameId);
    expect(await bobClient.next()).toEqual({ type: 'seat_available', canWatch: false });
    bobClient.send({ type: 'join' });

    expect(await aliceClient.next()).toMatchObject({
      type: 'game_state',
      yourColor: 'white',
      game: { status: 'active', black: { name: bob.name } },
    });
  });
});

describe('joining over the WebSocket (GitHub issue #222)', () => {
  it('a visitor is offered the seat and sees nothing of the game until they join; join → the game starts', async () => {
    const [alice, bob] = [await createTestPlayer(), await createTestPlayer()];
    const gameId = await createGame(alice, 'white');
    const white = await enterGame(alice, gameId);

    const visitor = await authenticatedClient(bob, gameId);
    expect(await visitor.next()).toEqual({ type: 'seat_available', canWatch: false });
    // Opening the link seats nobody, and the creator hears nothing of the visitor.
    expect(gameManager.findGame(gameId)).toMatchObject({ status: 'waiting', black: null });
    expect(visitor.unreadPresence()).toBe(0);

    visitor.send({ type: 'join' });

    // The next message is the started game: nothing of the waiting game came before it.
    expect(await visitor.next()).toMatchObject({
      type: 'game_state',
      role: 'player',
      yourColor: 'black',
      game: { status: 'active', white: { name: alice.name }, black: { name: bob.name } },
    });
    expect(await visitor.nextPresence()).toEqual({ type: 'opponent_presence', connected: true });
    expect(await white.next()).toMatchObject({ type: 'game_state', game: { status: 'active' } });
    // Bob is White's opponent now, on this connection: Black's first move is refused only by turn.
    visitor.send({ type: 'move', from: 'e7', to: 'e5' });
    expect(await visitor.next()).toMatchObject({ type: 'error', code: 'NOT_YOUR_TURN' });
  });

  it("a visitor's game action before joining → NOT_A_PLAYER, and the offer stands", async () => {
    const gameId = await createGame(await createTestPlayer(), 'white');
    const visitor = await authenticatedClient(await createTestPlayer(), gameId);
    await visitor.next(); // seat_available

    visitor.send({ type: 'resign' });

    expect(await visitor.next()).toMatchObject({ type: 'error', code: 'NOT_A_PLAYER' });
    visitor.send({ type: 'join' });
    expect(await visitor.next()).toMatchObject({ type: 'game_state', yourColor: 'black' });
  });

  it('two visitors join a private game at once: one plays; the other gets GAME_FULL, then 4403', async () => {
    const gameId = await createGame(await createTestPlayer(), 'white');
    const [bob, carol] = [await createTestPlayer(), await createTestPlayer()];
    const first = await authenticatedClient(bob, gameId);
    const second = await authenticatedClient(carol, gameId);
    await first.next();
    await second.next();

    first.send({ type: 'join' });
    second.send({ type: 'join' });

    expect(await first.next()).toMatchObject({ type: 'game_state', yourColor: 'black' });
    expect(await second.next()).toEqual({
      type: 'error',
      code: 'GAME_FULL',
      message: 'Someone just took the seat',
    });
    expect(await second.closed).toEqual({
      code: CLOSE_CODES.GAME_PRIVATE,
      reason: 'This game is private',
    });
  });

  it('two visitors join a public game at once: the other is offered to watch, and may', async () => {
    const alice = await createTestPlayer();
    const created = await request(server)
      .post('/games')
      .set('Cookie', alice.cookie)
      .send({ color: 'white', visibility: 'public' });
    const gameId = created.body.gameId as string;
    const [bob, carol] = [await createTestPlayer(), await createTestPlayer()];
    const first = await authenticatedClient(bob, gameId);
    const second = await authenticatedClient(carol, gameId);
    expect(await second.next()).toEqual({ type: 'seat_available', canWatch: true });
    await first.next();

    first.send({ type: 'join' });
    second.send({ type: 'join' });

    expect(await second.next()).toEqual({ type: 'seat_taken' });
    expect(await second.next()).toMatchObject({ type: 'error', code: 'GAME_FULL' });
    second.send({ type: 'watch' });
    expect(await second.next()).toMatchObject({ type: 'spectators', count: 1 });
    expect(await second.next()).toMatchObject({
      type: 'game_state',
      role: 'spectator',
      game: { status: 'active', black: { name: bob.name } },
    });
  });

  it('a visitor who starts a game of their own (another tab) → closed with 4431', async () => {
    const gameId = await createGame(await createTestPlayer(), 'white');
    const carol = await createTestPlayer();
    const visitor = await authenticatedClient(carol, gameId);
    await visitor.next();

    await createGame(carol, 'white');

    expect((await visitor.closed).code).toBe(CLOSE_CODES.PLAYING_ANOTHER_GAME);
  });

  it('the creator cancels while a visitor decides → the visitor is closed with 4000', async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, 'white');
    const visitor = await authenticatedClient(await createTestPlayer(), gameId);
    await visitor.next();

    await request(server).delete(`/games/${gameId}`).set('Cookie', alice.cookie).expect(204);

    expect(await visitor.closed).toEqual(GAME_ENDED);
  });
});

/**
 * Alice (white) and Bob (black) in an active game, both connected to it.
 * All presence messages of the setup are read, so tests start with empty presence queues.
 */
async function playingPair() {
  const alice = await createTestPlayer();
  const bob = await createTestPlayer();
  const gameId = await createGame(alice, 'white');
  takeSeat(gameId, bob);

  const white = await enterGame(alice, gameId);
  expect(await white.nextPresence()).toEqual({ type: 'opponent_presence', connected: false });

  const black = await enterGame(bob, gameId);
  expect(await black.nextPresence()).toEqual({ type: 'opponent_presence', connected: true });
  expect(await white.nextPresence()).toEqual({ type: 'opponent_presence', connected: true });
  // Black arriving cancels Black's reconnect countdown, so White gets the updated state too.
  expect(await white.next()).toMatchObject({
    type: 'game_state',
    game: { disconnectMsLeft: { white: null, black: null } },
  });

  return { gameId, white, black, alice, bob };
}

describe('move', () => {
  it('a legal move → both players receive the new game_state', async () => {
    const { white, black } = await playingPair();

    white.send({ type: 'move', from: 'e2', to: 'e4' });

    const expected = {
      type: 'game_state',
      game: { turn: 'black', moves: [{ color: 'white', from: 'e2', to: 'e4', san: 'e4' }] },
    };
    expect(await white.next()).toMatchObject({ ...expected, yourColor: 'white' });
    expect(await black.next()).toMatchObject({ ...expected, yourColor: 'black' });
  });

  it("game_state carries the clocks: White's first move starts Black's clock", async () => {
    type ClockMessage = {
      game: { clock: { whiteMs: number; blackMs: number; running: string } };
    };
    const { white, black } = await playingPair();

    white.send({ type: 'move', from: 'e2', to: 'e4' });
    const afterWhite = (await black.next()) as unknown as ClockMessage;
    await white.next();
    // Black's clock started a few real milliseconds before the message was created.
    expect(afterWhite.game.clock.running).toBe('black');
    expect(afterWhite.game.clock.whiteMs).toBe(600_000);
    expect(afterWhite.game.clock.blackMs).toBeGreaterThan(599_000);

    // Black "thinks" for 25 ms (timers can fire a millisecond early, hence the margin below).
    await new Promise((resolve) => setTimeout(resolve, 25));
    black.send({ type: 'move', from: 'e7', to: 'e5' });
    const afterBlack = (await white.next()) as unknown as ClockMessage;
    expect(afterBlack.game.clock.running).toBe('white');
    expect(afterBlack.game.clock.blackMs).toBeLessThanOrEqual(600_000 - 20); // first move cost time

    // The browser never sees the server's internal bookkeeping.
    expect(JSON.stringify(afterBlack)).not.toContain('runningSince');
  });

  it('the opponent replies; the move list grows', async () => {
    const { white, black } = await playingPair();

    white.send({ type: 'move', from: 'e2', to: 'e4' });
    await white.next();
    await black.next();
    black.send({ type: 'move', from: 'e7', to: 'e5' });

    const message = (await white.next()) as unknown as {
      game: { moves: { san: string }[]; turn: string };
    };
    expect(message.game.moves.map((m) => m.san)).toEqual(['e4', 'e5']);
    expect(message.game.turn).toBe('white');
  });

  it('out of turn → NOT_YOUR_TURN to the sender only', async () => {
    const { white, black } = await playingPair();

    black.send({ type: 'move', from: 'e7', to: 'e5' });
    expect(await black.next()).toMatchObject({ type: 'error', code: 'NOT_YOUR_TURN' });

    // White received nothing: its next message is the result of its own move.
    white.send({ type: 'move', from: 'd2', to: 'd4' });
    expect(await white.next()).toMatchObject({ type: 'game_state', game: { turn: 'black' } });
  });

  it('illegal move → ILLEGAL_MOVE', async () => {
    const { white } = await playingPair();

    white.send({ type: 'move', from: 'e2', to: 'e5' });

    expect(await white.next()).toMatchObject({
      type: 'error',
      code: 'ILLEGAL_MOVE',
      message: 'e2-e5 is not a legal move',
    });
  });

  it('badly formed square → INVALID_MESSAGE', async () => {
    const { white } = await playingPair();

    white.send({ type: 'move', from: 'z9', to: 'e4' });

    expect(await white.next()).toMatchObject({
      type: 'error',
      code: 'INVALID_MESSAGE',
      details: [expect.objectContaining({ path: 'from' })],
    });
  });

  it('a move before the opponent joined → GAME_NOT_ACTIVE', async () => {
    const { client } = await connectToOwnGame();

    client.send({ type: 'move', from: 'e2', to: 'e4' });

    expect(await client.next()).toMatchObject({ type: 'error', code: 'GAME_NOT_ACTIVE' });
  });

  it('a checkmating move → both players receive the finished game', async () => {
    const { white, black } = await playingPair();
    const line = [
      [white, 'f2', 'f3'],
      [black, 'e7', 'e5'],
      [white, 'g2', 'g4'],
      [black, 'd8', 'h4'],
    ] as const;

    let last: Message | undefined;
    for (const [player, from, to] of line) {
      player.send({ type: 'move', from, to });
      last = await white.next();
      await black.next();
    }

    expect(last).toMatchObject({
      game: { status: 'finished', result: { winner: 'black', reason: 'checkmate' } },
    });
  });
});

describe('resign', () => {
  it('both players receive the finished game; the opponent wins', async () => {
    const { white, black } = await playingPair();

    black.send({ type: 'resign' });

    const expected = { status: 'finished', result: { winner: 'white', reason: 'resignation' } };
    expect(await black.next()).toMatchObject({ type: 'game_state', game: expected });
    expect(await white.next()).toMatchObject({ type: 'game_state', game: expected });
  });

  it('after the result, both connections close with 4000 (GitHub issue #177)', async () => {
    const { white, black } = await playingPair();
    black.send({ type: 'resign' });
    await black.next();
    await white.next();

    expect(await white.closed).toEqual(GAME_ENDED);
    expect(await black.closed).toEqual(GAME_ENDED);
  });
});

describe('draw offers', () => {
  /** 1. e4 e5 played: White to move, draws allowed. */
  async function openedPair() {
    const pair = await playingPair();
    const { white, black } = pair;
    await actAndRead(pair, white, { type: 'move', from: 'e2', to: 'e4' });
    await actAndRead(pair, black, { type: 'move', from: 'e7', to: 'e5' });
    return pair;
  }

  it('before the first move → DRAW_TOO_EARLY to the sender only', async () => {
    const { white, black } = await playingPair();

    white.send({ type: 'offer_draw' });
    expect(await white.next()).toMatchObject({ type: 'error', code: 'DRAW_TOO_EARLY' });

    // Black received nothing: its next message is the result of White's first move.
    white.send({ type: 'move', from: 'e2', to: 'e4' });
    expect(await black.next()).toMatchObject({
      type: 'game_state',
      game: { moves: [expect.objectContaining({ san: 'e4' })], drawOffer: null },
    });
  });

  it('offer → both see drawOffer; accept → both see draw_agreed', async () => {
    const { white, black } = await openedPair();

    white.send({ type: 'offer_draw' });
    expect(await white.next()).toMatchObject({ game: { drawOffer: 'white' } });
    expect(await black.next()).toMatchObject({ game: { drawOffer: 'white' } });

    black.send({ type: 'accept_draw' });
    const expected = {
      status: 'finished',
      drawOffer: null,
      result: { winner: null, reason: 'draw_agreed' },
    };
    expect(await black.next()).toMatchObject({ game: expected });
    expect(await white.next()).toMatchObject({ game: expected });
  });

  it('decline → both see the offer cleared, the game goes on', async () => {
    const { white, black } = await openedPair();
    white.send({ type: 'offer_draw' });
    await white.next();
    await black.next();

    black.send({ type: 'decline_draw' });

    const expected = { game: { status: 'active', drawOffer: null } };
    expect(await black.next()).toMatchObject(expected);
    expect(await white.next()).toMatchObject(expected);
  });

  it('errors go to the sender only: DRAW_ALREADY_OFFERED, NO_DRAW_OFFER', async () => {
    const { white, black } = await openedPair();

    black.send({ type: 'accept_draw' });
    expect(await black.next()).toMatchObject({ type: 'error', code: 'NO_DRAW_OFFER' });

    white.send({ type: 'offer_draw' });
    await white.next();
    expect(await black.next()).toMatchObject({ game: { drawOffer: 'white' } });

    white.send({ type: 'offer_draw' });
    expect(await white.next()).toMatchObject({ type: 'error', code: 'DRAW_ALREADY_OFFERED' });

    // Black received nothing for either error: its next message is its own decline's result.
    black.send({ type: 'decline_draw' });
    expect(await black.next()).toMatchObject({ type: 'game_state', game: { drawOffer: null } });
  });
});

describe('opponent presence and reconnecting', () => {
  it('connecting alone → told the opponent is not connected', async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, 'white');

    const client = await enterGame(alice, gameId);

    expect(await client.nextPresence()).toEqual({ type: 'opponent_presence', connected: false });
  });

  it('the opponent closing the page → connected: false', async () => {
    const { white, black } = await playingPair();

    black.ws.close();

    expect(await white.nextPresence()).toEqual({ type: 'opponent_presence', connected: false });
  });

  it('the opponent leaving starts their 60 s reconnect countdown; coming back cancels it', async () => {
    const { gameId, white, black, bob } = await playingPair();

    black.ws.close();
    await white.nextPresence();
    const away = (await white.next()) as unknown as {
      game: { disconnectMsLeft: { black: number | null } };
    };
    expect(away.game.disconnectMsLeft.black).toBeGreaterThan(59_000);
    expect(away.game.disconnectMsLeft.black).toBeLessThanOrEqual(60_000);

    const blackAgain = await authenticatedClient(bob, gameId);

    expect(await blackAgain.next()).toMatchObject({
      game: { disconnectMsLeft: { white: null, black: null } },
    });
    expect(await white.next()).toMatchObject({
      game: { disconnectMsLeft: { white: null, black: null } },
    });
  });

  it('reconnecting = connecting to the same game again: full state, and both sides told', async () => {
    const { gameId, white, black, bob } = await playingPair();
    white.send({ type: 'move', from: 'e2', to: 'e4' });
    await white.next();
    await black.next();

    black.ws.close();
    await white.nextPresence(); // connected: false

    const blackAgain = await authenticatedClient(bob, gameId);

    expect(await blackAgain.next()).toMatchObject({
      type: 'game_state',
      yourColor: 'black',
      game: { moves: [{ san: 'e4' }], turn: 'black' },
    });
    expect(await blackAgain.nextPresence()).toEqual({
      type: 'opponent_presence',
      connected: true,
    });
    expect(await white.nextPresence()).toEqual({ type: 'opponent_presence', connected: true });
  });

  it('opening the game again (another tab or device) takes it over: the old one closes with 4410, the opponent sees nothing (#220)', async () => {
    const { gameId, white, black, bob } = await playingPair();

    const blackTab2 = await enterGame(bob, gameId);
    expect(await blackTab2.nextPresence()).toEqual({ type: 'opponent_presence', connected: true });

    expect(await black.closed).toEqual(TAKEN_OVER);

    // A round trip through the server, so the close above has certainly been handled.
    white.send({ type: 'move', from: 'e2', to: 'e4' });
    const moved = await white.next();
    // Bob never counted as away: no countdown, no presence change.
    expect(moved).toMatchObject({ game: { disconnectMsLeft: { white: null, black: null } } });
    expect(white.unreadPresence()).toBe(0);

    // The new tab plays on.
    expect(await blackTab2.next()).toMatchObject({ type: 'game_state', game: { turn: 'black' } });
    blackTab2.send({ type: 'move', from: 'e7', to: 'e5' });
    expect(await white.next()).toMatchObject({ game: { turn: 'white' } });

    blackTab2.ws.close(); // the last connection closes → now the opponent is told
    expect(await white.nextPresence()).toEqual({ type: 'opponent_presence', connected: false });
  });

  it("'presence' (both players) goes to everyone: on connecting, and when a player connects or leaves (#220)", async () => {
    const alice = await createTestPlayer();
    const bob = await createTestPlayer();
    const gameId = await createGame(alice, 'white');
    takeSeat(gameId, bob);

    const white = await enterGame(alice, gameId);
    expect(await white.nextPlayersPresence()).toEqual({
      type: 'presence',
      white: true,
      black: false,
    });
    const black = await enterGame(bob, gameId);
    expect(await black.nextPlayersPresence()).toEqual({
      type: 'presence',
      white: true,
      black: true,
    });
    expect(await white.nextPlayersPresence()).toEqual({
      type: 'presence',
      white: true,
      black: true,
    });

    black.ws.close();
    expect(await white.nextPlayersPresence()).toEqual({
      type: 'presence',
      white: true,
      black: false,
    });
  });
});

/** Send a message; both players receive the resulting game_state. Returns White's copy. */
async function actAndRead(
  pair: { white: TestClient; black: TestClient },
  sender: TestClient,
  message: object,
): Promise<Message> {
  sender.send(message);
  const [whiteState] = await Promise.all([pair.white.next(), pair.black.next()]);
  return whiteState;
}

describe('the removed rematch (GitHub issue #177)', () => {
  it("'offer_rematch' is no longer a message → INVALID_MESSAGE; the game has no rematch state", async () => {
    const pair = await playingPair();
    const { white } = pair;
    const state = await actAndRead(pair, white, { type: 'move', from: 'e2', to: 'e4' });
    expect(state.game).not.toHaveProperty('rematch');
    expect(state.game).not.toHaveProperty('rematchOf');

    for (const type of ['offer_rematch', 'accept_rematch', 'decline_rematch']) {
      white.send({ type });
      expect(await white.next()).toMatchObject({ type: 'error', code: 'INVALID_MESSAGE' });
    }
  });
});

describe('the removed activity check', () => {
  it("'still_here' is no longer a message → INVALID_MESSAGE; the game has no inactivity timer", async () => {
    const pair = await playingPair();
    const { white } = pair;
    const state = await actAndRead(pair, white, { type: 'move', from: 'e2', to: 'e4' });
    expect(state.game).not.toHaveProperty('inactivityMsLeft');

    white.send({ type: 'still_here' });

    expect(await white.next()).toMatchObject({ type: 'error', code: 'INVALID_MESSAGE' });
  });
});

describe('the removed takeback (undo)', () => {
  it("'request_takeback' is no longer a message → INVALID_MESSAGE; the game has no takeback state", async () => {
    const pair = await playingPair();
    const { white } = pair;
    const state = await actAndRead(pair, white, { type: 'move', from: 'e2', to: 'e4' });
    expect(state.game).not.toHaveProperty('takeback');
    expect(state.game).not.toHaveProperty('takebackMsLeft');

    white.send({ type: 'request_takeback' });

    expect(await white.next()).toMatchObject({ type: 'error', code: 'INVALID_MESSAGE' });
  });
});

// GitHub issue #177: memory holds only waiting and active games. At the end every connection of
// the game gets the final game_state (the result), then 4000; the game is then read only from the
// database (past games), so a new connection or GET /games/<id> finds nothing.
describe('the end of a game (GitHub issues #177, #221)', () => {
  /**
   * Read messages until the finished game_state; then the save status (saved), then the
   * connection closes with 4000.
   */
  async function expectResultThenClosed(client: TestClient, result: object): Promise<void> {
    for (;;) {
      const message = await client.next();
      if ((message as { game?: { status?: string } }).game?.status !== 'finished') continue;
      expect(message).toMatchObject({ type: 'game_state', game: { result } });
      break;
    }
    expect(await client.next()).toEqual({ type: 'game_saved', saved: true });
    expect(await client.closed).toEqual(GAME_ENDED);
  }

  /** Both players get the result, then 4000; the game has left memory. */
  async function expectEnded(
    pair: Awaited<ReturnType<typeof playingPair>>,
    result: object,
  ): Promise<void> {
    await expectResultThenClosed(pair.white, result);
    await expectResultThenClosed(pair.black, result);
    const read = await request(server)
      .get(`/games/${pair.gameId}`)
      .set('Cookie', pair.alice.cookie);
    expect(read.status).toBe(404);
  }

  it('resignation → both get the result, then 4000', async () => {
    const pair = await playingPair();
    pair.black.send({ type: 'resign' });
    await expectEnded(pair, { winner: 'white', reason: 'resignation' });
  });

  it('checkmate → both get the result, then 4000', async () => {
    const pair = await playingPair();
    const { white, black } = pair;
    for (const [player, from, to] of [
      [white, 'f2', 'f3'],
      [black, 'e7', 'e5'],
      [white, 'g2', 'g4'],
    ] as const) {
      await actAndRead(pair, player, { type: 'move', from, to });
    }
    black.send({ type: 'move', from: 'd8', to: 'h4' });
    await expectEnded(pair, { winner: 'black', reason: 'checkmate' });
  });

  it('a draw agreed → both get the result, then 4000', async () => {
    const pair = await playingPair();
    const { white, black } = pair;
    await actAndRead(pair, white, { type: 'move', from: 'e2', to: 'e4' });
    await actAndRead(pair, black, { type: 'move', from: 'e7', to: 'e5' });
    await actAndRead(pair, white, { type: 'offer_draw' });
    black.send({ type: 'accept_draw' });
    await expectEnded(pair, { winner: null, reason: 'draw_agreed' });
  });

  it('the game ending while the opponent is away → the player still there gets it, then 4000', async () => {
    const pair = await playingPair();
    const { white, black } = pair;
    await actAndRead(pair, white, { type: 'move', from: 'e2', to: 'e4' });
    black.ws.close();
    await white.nextPresence(); // connected: false

    white.send({ type: 'resign' });

    await expectResultThenClosed(white, { winner: 'black', reason: 'resignation' });
  });

  describe('while the finished game is saved (#221)', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    /** The next save waits until the returned function is called (with whether it fails). */
    function holdTheSave(): (fail?: boolean) => void {
      const original = memoryGamesRepository.insertFinishedGame.bind(memoryGamesRepository);
      let release!: (fail: boolean) => void;
      const released = new Promise<boolean>((resolve) => (release = resolve));
      jest
        .spyOn(memoryGamesRepository, 'insertFinishedGame')
        .mockImplementationOnce(async (game, moves) => {
          if (await released) throw new Error('database unreachable');
          return original(game, moves);
        });
      return (fail = false) => release(fail);
    }

    /** Read messages until the finished game_state. */
    async function readUntilResult(client: TestClient): Promise<Message> {
      for (;;) {
        const message = await client.next();
        if ((message as { game?: { status?: string } }).game?.status === 'finished') return message;
      }
    }

    it('the game stays, finished: a new connection gets the result, actions get GAME_OVER; then saved, 4000', async () => {
      const release = holdTheSave();
      const pair = await playingPair();
      pair.black.send({ type: 'resign' });
      await readUntilResult(pair.white);
      await readUntilResult(pair.black);

      // A second tab of Black's opens now: it takes the game over and sees the result.
      const again = await authenticatedClient(pair.bob, pair.gameId);
      expect(await again.next()).toMatchObject({
        type: 'game_state',
        game: { status: 'finished', result: { winner: 'white', reason: 'resignation' } },
      });
      pair.white.send({ type: 'move', from: 'e2', to: 'e4' });
      expect(await pair.white.next()).toMatchObject({ type: 'error', code: 'GAME_OVER' });
      const read = await request(server)
        .get(`/games/${pair.gameId}`)
        .set('Cookie', pair.alice.cookie);
      expect(read.body).toMatchObject({ status: 'finished' });

      release();

      for (const client of [pair.white, again]) {
        expect(await client.next()).toEqual({ type: 'game_saved', saved: true });
        expect(await client.closed).toEqual(GAME_ENDED);
      }
      const after = await request(server)
        .get(`/games/${pair.gameId}`)
        .set('Cookie', pair.alice.cookie);
      expect(after.status).toBe(404);
    });

    it('a save that fails: the players are told saved: false, then 4000', async () => {
      const release = holdTheSave();
      const pair = await playingPair();
      pair.black.send({ type: 'resign' });
      await readUntilResult(pair.white);
      await readUntilResult(pair.black);

      release(true);

      for (const client of [pair.white, pair.black]) {
        expect(await client.next()).toEqual({ type: 'game_saved', saved: false });
        expect(await client.closed).toEqual(GAME_ENDED);
      }
    });
  });

  it('a new connection to the finished game (e.g. a second tab) → 4404, like an unknown game', async () => {
    const pair = await playingPair();
    pair.black.send({ type: 'resign' });
    await expectEnded(pair, { winner: 'white', reason: 'resignation' });

    const late = await connect(pair.gameId, pair.bob.cookie);

    expect(await late.closed).toEqual({
      code: CLOSE_CODES.GAME_NOT_FOUND,
      reason: 'Game not found',
    });
  });
});

describe('a waiting game leaving memory (GitHub issue #86)', () => {
  it("the creator cancels (DELETE /games/:id) → the creator's open connection closes with 4000", async () => {
    const { client, gameId, player } = await connectToOwnGame();

    await request(server).delete(`/games/${gameId}`).set('Cookie', player.cookie).expect(204);

    expect(await client.closed).toEqual(GAME_ENDED);
  });

  it("the 4-hour cleanup → the creator's open connection closes with 4000", async () => {
    const { client } = await connectToOwnGame();

    expect(gameManager.removeStaleWaitingGames(Date.now() + WAITING_GAME_TTL_MS + 1)).toBe(1);

    expect(await client.closed).toEqual(GAME_ENDED);
  });

  it("another game's removal closes nothing else", async () => {
    const kept = await connectToOwnGame();
    const cancelled = await connectToOwnGame();

    await request(server)
      .delete(`/games/${cancelled.gameId}`)
      .set('Cookie', cancelled.player.cookie)
      .expect(204);
    await cancelled.client.closed;

    kept.client.send({ type: 'dance' }); // still open and answering
    expect(await kept.client.next()).toMatchObject({ code: 'INVALID_MESSAGE' });
  });
});

// GitHub issue #1. The limits are the production values, from tests/setup-env.ts: a burst of 20
// messages, 10 a second, 3 warnings → closed; 10 connections per player. Every other test in this
// file plays normally under them.
describe('limits (GitHub issue #1)', () => {
  const junk = { type: 'dance' }; // answered with INVALID_MESSAGE: one answer per message handled
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('a burst of 25 messages: 20 handled, then RATE_LIMITED once; the rest refill over time', async () => {
    const { client } = await connectToOwnGame();

    for (let i = 0; i < 25; i++) client.send(junk);

    for (let i = 0; i < 20; i++) {
      expect(await client.next()).toMatchObject({ code: 'INVALID_MESSAGE' });
    }
    expect(await client.next()).toEqual({
      type: 'error',
      code: 'RATE_LIMITED',
      message: 'Too many messages: slow down',
    });
    expect(client.ws.readyState).toBe(WebSocket.OPEN);

    await wait(250); // 2 messages refilled
    client.send(junk);
    client.send(junk);
    expect(await client.next()).toMatchObject({ code: 'INVALID_MESSAGE' });
    expect(await client.next()).toMatchObject({ code: 'INVALID_MESSAGE' });
  });

  it('100 messages a second: RATE_LIMITED twice, a second apart, then closed with 4429', async () => {
    const { client } = await connectToOwnGame();
    const warnings: number[] = [];
    let handled = 0;
    client.ws.on('message', (data) => {
      const message = JSON.parse(data.toString()) as Message;
      if (message.code === 'RATE_LIMITED') warnings.push(Date.now());
      else handled++;
    });

    const flood = setInterval(() => {
      if (client.ws.readyState === WebSocket.OPEN) client.send(junk);
    }, 10);
    const closed = await client.closed;
    clearInterval(flood);

    expect(closed).toEqual({ code: CLOSE_CODES.TOO_MANY_REQUESTS, reason: 'Too many messages' });
    expect(warnings).toHaveLength(2);
    expect(warnings[1]! - warnings[0]!).toBeGreaterThanOrEqual(900); // timer precision
    expect(handled).toBeGreaterThanOrEqual(20); // the burst, plus what refilled
  }, 10_000);

  // One connection per user per game (#220), so only someone watching many public games can
  // reach the limit.
  /** `count` waiting public games, each by its own creator. */
  async function publicGames(count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const creator = await createTestPlayer();
      const res = await request(server)
        .post('/games')
        .set('Cookie', creator.cookie)
        .send({ visibility: 'public' });
      ids.push(res.body.gameId as string);
    }
    return ids;
  }

  it('a user can have 4 connections in tests (watching 4 games); the 5th is closed with 4429, the others stay open', async () => {
    const carol = await createTestPlayer();
    const [lastGame, ...games] = await publicGames(5);
    const tabs: TestClient[] = [];
    for (const gameId of games) tabs.push(await authenticatedClient(carol, gameId));

    const fifth = await connect(lastGame!, carol.cookie);

    expect(await fifth.closed).toEqual({
      code: CLOSE_CODES.TOO_MANY_REQUESTS,
      reason: 'Too many connections',
    });
    expect(tabs.every((tab) => tab.ws.readyState === WebSocket.OPEN)).toBe(true);
  });

  it('opening one of those games again is a takeover, not one more connection', async () => {
    const carol = await createTestPlayer();
    const games = await publicGames(4);
    const tabs: TestClient[] = [];
    for (const gameId of games) tabs.push(await authenticatedClient(carol, gameId));

    const again = await authenticatedClient(carol, games[0]!);

    expect(await tabs[0]!.closed).toEqual(TAKEN_OVER);
    expect(again.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('the limit is per user: another player connects; closing a connection frees its place', async () => {
    const carol = await createTestPlayer();
    const [lastGame, ...games] = await publicGames(5);
    const tabs: TestClient[] = [];
    for (const gameId of games) tabs.push(await authenticatedClient(carol, gameId));

    await connectToOwnGame(); // someone else: not limited by Carol's

    tabs[0]!.ws.close();
    await tabs[0]!.closed;
    await wait(50); // the server has handled the close too
    await authenticatedClient(carol, lastGame!);
  });
});

// Sessions are better-auth's (GitHub issue #131): 7 days, renewed by use over HTTP. Instead of
// waiting, the tests move Date forward (moveClockBy: real timers keep running).
describe('session expiry and sign-out (GitHub issues #2, #131)', () => {
  const junk = { type: 'dance' }; // answered with INVALID_MESSAGE when handled
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /**
   * The shared HTTP server with a fast heartbeat (the shared WebSocket server pings every 10 s)
   * until stop(), so a test sees many heartbeats run. It replaces the shared WebSocket server for
   * the test, not runs next to it: both would follow the same games' events.
   */
  async function startFastServer() {
    wsServer.close();
    const fastWs = attachWebSocketServer(server, { heartbeatIntervalMs: 50 });
    return {
      base: baseUrl,
      stop() {
        fastWs.close();
        wsServer = attachWebSocketServer(server);
      },
    };
  }

  /** A player in a game, and their sign-in on another device (which ends the first session). */
  async function signInElsewhere(player: TestPlayer) {
    return (await createSessionFor(player.playerId)).cookie;
  }

  // GitHub issue #177: a game connection's session is checked only when it connects.
  it("messages are handled after the session's end time too: it is never checked again", async () => {
    const { client } = await connectToOwnGame();

    moveClockBy(7 * DAY_MS + 1_000);
    client.send(junk);

    expect(await client.next()).toMatchObject({ code: 'INVALID_MESSAGE' });
  });

  /** Read messages until one matches; the test's timeout ends it if none does. */
  async function readUntil(client: TestClient, matches: (message: Message) => boolean) {
    for (;;) {
      const message = await client.next();
      if (matches(message)) return message;
    }
  }
  const hasStatus = (status: string) => (message: Message) =>
    message.type === 'game_state' && JSON.stringify(message.game).includes(`"status":"${status}"`);

  /**
   * Alice (white) and Bob playing on this server, both connected ('authenticated' read).
   * `aliceSessionMs`: Alice's session ends this long after she connects (instead of in 7 days),
   * so it runs out during the game without moving the clock (which would end the game on time).
   */
  async function playOn(base: string, { aliceSessionMs }: { aliceSessionMs?: number } = {}) {
    const alice = await createTestPlayer();
    const bob = await createTestPlayer();
    const gameId = await createGame(alice, 'white');
    takeSeat(gameId, bob);
    if (aliceSessionMs !== undefined) {
      const session = storedSessions().find(({ id }) => id === alice.sessionId)!;
      session.expiresAt = new Date(Date.now() + aliceSessionMs);
    }
    const white = await connect(gameId, alice.cookie, base);
    const black = await connect(gameId, bob.cookie, base);
    for (const client of [white, black]) expect((await client.next()).type).toBe('authenticated');
    return { gameId, alice, bob, white, black };
  }

  // PR #163 review: a player in a game may finish it, even if their session runs out meanwhile.
  // GitHub issue #177: the end closes every connection of the game with 4000, this one too.
  it('a session that runs out mid-game: the game goes on to the end, then closes with 4000', async () => {
    const fast = await startFastServer();
    try {
      const { alice, white, black } = await playOn(fast.base, { aliceSessionMs: 200 });
      await wait(400); // past the end time, several heartbeats
      // The page's HTTP calls find the session gone (better-auth deletes the row and its hook
      // reports it as expired): the game connection still stays.
      await request(server).get('/me').set('Cookie', alice.cookie).expect(401);
      await wait(100);

      expect(white.ws.readyState).toBe(WebSocket.OPEN);
      white.send({ type: 'move', from: 'e2', to: 'e4' });
      await readUntil(black, (m) => JSON.stringify(m).includes('"san":"e4"'));

      black.send({ type: 'resign' });

      await readUntil(white, hasStatus('finished')); // the result arrives first
      // "Game ended", not 4409: the expired session never closes a game connection.
      expect(await white.closed).toEqual(GAME_ENDED);
      expect(await black.closed).toEqual(GAME_ENDED);
    } finally {
      fast.stop();
    }
  });

  it('a session that runs out while waiting for the opponent: the connection stays', async () => {
    const fast = await startFastServer();
    try {
      const player = await createTestPlayer();
      const gameId = await createGame(player, 'white');
      // (After creating the game: that HTTP request would renew a session this close to its end.)
      const session = storedSessions().find(({ id }) => id === player.sessionId)!;
      session.expiresAt = new Date(Date.now() + 200);
      const client = await connect(gameId, player.cookie, fast.base);
      expect((await client.next()).type).toBe('authenticated');

      await wait(400);

      expect(client.ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      fast.stop();
    }
  });

  // GitHub issue #220: nothing that happens to the session closes an open connection. It is
  // checked again only when the page connects or reconnects.
  it('a sign-out mid-game leaves the open connection: the player plays on', async () => {
    const { alice, white, black } = await playOn(baseUrl);
    for (const client of [white, black]) await readUntil(client, (m) => m.type === 'game_state');

    await request(server).post('/api/auth/sign-out').set('Cookie', alice.cookie).expect(200);
    await wait(50);

    expect(white.ws.readyState).toBe(WebSocket.OPEN);
    white.send({ type: 'move', from: 'e2', to: 'e4' });
    await readUntil(black, (m) => JSON.stringify(m).includes('"san":"e4"'));
  });

  it('a sign-in on another device leaves the old one open until the new device opens the game: then it takes over (4410)', async () => {
    const { gameId, white: oldDevice, black, alice } = await playingPair();
    oldDevice.send({ type: 'move', from: 'e2', to: 'e4' });
    expect(await oldDevice.next()).toMatchObject({ type: 'game_state', game: { turn: 'black' } });
    expect(await black.next()).toMatchObject({ type: 'game_state', game: { turn: 'black' } });

    const newCookie = await signInElsewhere(alice);
    await wait(50);

    // One session left, the new device's; the old device's connection is still open.
    expect(storedSessions().filter((row) => row.userId === alice.playerId)).toHaveLength(1);
    expect(oldDevice.ws.readyState).toBe(WebSocket.OPEN);

    // The new device opens the running game: it takes over, and plays on.
    const newDevice = await enterGame({ ...alice, cookie: newCookie }, gameId);
    expect(await oldDevice.closed).toEqual(TAKEN_OVER);
    expect(black.ws.readyState).toBe(WebSocket.OPEN);
    black.send({ type: 'move', from: 'e7', to: 'e5' });
    await readUntil(
      newDevice,
      (m) =>
        m.type === 'game_state' &&
        (m as unknown as { game: { turn: string } }).game.turn === 'white',
    );
    newDevice.send({ type: 'move', from: 'g1', to: 'f3' });
    await readUntil(
      newDevice,
      (m) =>
        m.type === 'game_state' &&
        (m as unknown as { game: { turn: string } }).game.turn === 'black',
    );
  });

  it('the old device reconnecting after a sign-in elsewhere → closed with "Signed in on another device"', async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, 'white');
    await signInElsewhere(alice);

    const again = await connect(gameId, alice.cookie);

    expect(await again.closed).toEqual({
      code: CLOSE_CODES.SESSION_ENDED,
      reason: 'Signed in on another device',
    });
  });

  it("the takeover's log line carries the client's IP behind nginx (GitHub issue #6)", async () => {
    const player = await createTestPlayer();
    const gameId = await createGame(player, 'white');
    // TRUST_PROXY_HOPS=1 in tests: the address nginx appended counts, not what the client sent.
    const client = await connect(gameId, player.cookie, baseUrl, {
      'X-Forwarded-For': '6.6.6.6, 203.0.113.9',
    });
    expect((await client.next()).type).toBe('authenticated');
    const logs: LogDetails[] = [];
    setLogListener((entry) => logs.push(entry.details));

    try {
      await enterGame(player, gameId);
      await client.closed;
    } finally {
      setLogListener(undefined);
    }

    const line = logs.find(
      (log) => log.message === 'websocket closed: game opened on another device',
    );
    expect(line?.data.ip).toBe('203.0.113.9');
  });

  it('sign out everywhere, an admin ending the sessions, an admin ban (#133): the open connection stays', async () => {
    const admin = await createTestAdmin();
    const context = await testAuth.$context;
    const endings: [string, (player: TestPlayer) => Promise<unknown>][] = [
      ['sign out everywhere', (p) => context.internalAdapter.deleteUserSessions(p.playerId)],
      [
        'admin end-sessions',
        (p) =>
          request(server)
            .post(`/admin/users/${p.name}/end-sessions`)
            .set('Cookie', admin.cookie)
            .expect(204),
      ],
      [
        'admin ban',
        (p) =>
          request(server)
            .post(`/admin/users/${p.name}/ban`)
            .set('Cookie', admin.cookie)
            .send({ reason: 'cheating' })
            .expect(200),
      ],
    ];
    for (const [, end] of endings) {
      const { client, player } = await connectToOwnGame();
      await end(player);
      await wait(50);
      expect(client.ws.readyState).toBe(WebSocket.OPEN);
      client.send(junk); // still handled
      expect(await client.next()).toMatchObject({ code: 'INVALID_MESSAGE' });
    }
  });

  it('a banned player reconnecting → 4401 (no session any more)', async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, 'white');
    const admin = await createTestAdmin();
    await request(server)
      .post(`/admin/users/${alice.name}/ban`)
      .set('Cookie', admin.cookie)
      .send({ reason: 'cheating' })
      .expect(200);

    const again = await connect(gameId, alice.cookie);
    expect(await again.closed).toEqual({ code: CLOSE_CODES.AUTH_FAILED, reason: 'Not logged in' });
  });

  it('after sign-out: that device reconnects → 4401', async () => {
    const player = await createTestPlayer();
    const gameId = await createGame(player, 'white');

    await request(server).post('/api/auth/sign-out').set('Cookie', player.cookie).expect(200);

    const again = await connect(gameId, player.cookie);
    expect(await again.closed).toEqual({ code: CLOSE_CODES.AUTH_FAILED, reason: 'Not logged in' });
  });

  it('sign-out without a session cookie closes nobody', async () => {
    const { client: alice } = await connectToOwnGame();

    await request(server).post('/api/auth/sign-out').expect(200);

    alice.send(junk);
    expect(await alice.next()).toMatchObject({ code: 'INVALID_MESSAGE' });
  });
});
