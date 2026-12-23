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
import { WebSocket } from 'ws';
import { createApp } from '../../../src/app.js';
import { CLOSE_CODES } from '../../../src/websocket/protocol.js';
import {
  attachWebSocketServer,
  type WebSocketServerHandle,
} from '../../../src/websocket/ws-server.js';
import { getAuth } from '../../../src/auth/auth.js';
import { clearUsers } from '../../support/memory-repositories.js';
import { createSessionFor, storedSessions, testAuth } from '../../support/test-auth.js';
import { DAY_MS, moveClockBy } from '../../support/clock.js';
import { createTestAdmin, createTestPlayer, type TestPlayer } from '../../support/players.js';
import {
  WAITING_GAME_TTL_MS,
  clearGames,
  closeFinishedGame,
  removeStaleWaitingGames,
} from '../../../src/services/games.service.js';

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
  clearGames();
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

/** Connect to this game with this session cookie (none: like a browser that isn't logged in). */
async function connect(gameId: string, cookie?: string, base = baseUrl): Promise<TestClient> {
  const ws = new WebSocket(`${base}/ws/games/${gameId}`, {
    origin: TEST_ORIGIN,
    headers: cookie ? { Cookie: cookie } : {},
  });
  openClients.push(ws);

  const main = messageQueue();
  const presence = messageQueue();
  ws.on('message', (data) => {
    const message = JSON.parse(data.toString()) as Message;
    (message.type === 'opponent_presence' ? presence : main).push(message);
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

  it.each([
    ['an unknown session', 'qc.session_token=unknown.signature'],
    ["the old login's cookies (before #131)", 'qc_access=a.b.c; qc_refresh=d.e.f'],
  ])('%s → connection closed with 4401', async (_case, cookie) => {
    const client = await connect(UNKNOWN_GAME_ID, cookie);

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

  it('a finished game in its rematch window can be connected to (e.g. a second tab)', async () => {
    const pair = await playingPair();
    await actAndRead(pair, pair.white, { type: 'resign' });

    const blackTab2 = await authenticatedClient(pair.bob, pair.gameId);

    expect(await blackTab2.next()).toMatchObject({
      type: 'game_state',
      yourColor: 'black',
      game: { status: 'finished', result: { winner: 'black', reason: 'resignation' } },
    });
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

  it("someone else's game → closed with 4403; nothing about the game is sent", async () => {
    const alice = await createTestPlayer();
    const mallory = await createTestPlayer();
    const gameId = await createGame(alice, 'white');

    const client = await connect(gameId, mallory.cookie);
    const received: unknown[] = [];
    client.ws.on('message', (data) => received.push(data));

    expect(await client.closed).toEqual({
      code: CLOSE_CODES.NOT_A_PLAYER,
      reason: 'Not a player in this game',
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

    // Bob joins over HTTP; Alice's open WebSocket receives the new state.
    await request(server).post(`/games/${gameId}/join`).set('Cookie', bob.cookie);

    expect(await aliceClient.next()).toMatchObject({
      type: 'game_state',
      yourColor: 'white',
      game: { status: 'active', black: { name: bob.name } },
    });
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
  await request(server).post(`/games/${gameId}/join`).set('Cookie', bob.cookie);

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

  it('after the end, any action → GAME_OVER', async () => {
    const { white, black } = await playingPair();
    black.send({ type: 'resign' });
    await black.next();
    await white.next();

    white.send({ type: 'offer_draw' });

    expect(await white.next()).toMatchObject({ type: 'error', code: 'GAME_OVER' });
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

  it("a player's second tab changes nothing for the opponent", async () => {
    const { gameId, white, black, bob } = await playingPair();

    const blackTab2 = await enterGame(bob, gameId);
    await blackTab2.nextPresence();

    black.ws.close(); // tab 1 closes; tab 2 is still open
    await once(black.ws, 'close');

    // A round trip through the server, so the close above has certainly been handled.
    white.send({ type: 'move', from: 'e2', to: 'e4' });
    await white.next();

    expect(white.unreadPresence()).toBe(0);

    blackTab2.ws.close(); // the last tab closes → now the opponent is told
    expect(await white.nextPresence()).toEqual({ type: 'opponent_presence', connected: false });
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

const GAME_ENDED = { code: CLOSE_CODES.GAME_ENDED, reason: 'Game ended' };

describe('rematch over WebSocket', () => {
  /** Resign, offer, accept: returns the new game's id, read from the old game's last state. */
  async function startRematch(pair: Awaited<ReturnType<typeof playingPair>>): Promise<string> {
    const { white, black } = pair;
    await actAndRead(pair, white, { type: 'resign' });
    expect(await actAndRead(pair, white, { type: 'offer_rematch' })).toMatchObject({
      game: { rematch: { offeredBy: 'white', nextGameId: null } },
    });
    const state = (await actAndRead(pair, black, { type: 'accept_rematch' })) as unknown as {
      game: { rematch: { nextGameId: string; closed: boolean } };
    };
    expect(state.game.rematch).toMatchObject({ nextGameId: expect.any(String), closed: true });
    return state.game.rematch.nextGameId;
  }

  it('offer → accept: both get the new id, then both old connections close with 4000', async () => {
    const pair = await playingPair();

    await startRematch(pair);

    expect(await pair.white.closed).toEqual(GAME_ENDED);
    expect(await pair.black.closed).toEqual(GAME_ENDED);
  });

  it('both connect to the new game: colors swapped, nobody loses during the reconnect', async () => {
    const pair = await playingPair();
    const nextGameId = await startRematch(pair);

    // Alice (now Black) connects first: Bob (now White) gets the 1-minute countdown.
    const newBlack = await authenticatedClient(pair.alice, nextGameId);
    expect(await newBlack.next()).toMatchObject({
      type: 'game_state',
      yourColor: 'black',
      game: { gameId: nextGameId, status: 'active', disconnectMsLeft: { black: null } },
    });
    expect(await newBlack.nextPresence()).toEqual({ type: 'opponent_presence', connected: false });

    // Bob connects: the countdown is cleared for both, and the game is played normally.
    const newWhite = await authenticatedClient(pair.bob, nextGameId);
    const cleared = { game: { disconnectMsLeft: { white: null, black: null } } };
    expect(await newWhite.next()).toMatchObject({ ...cleared, yourColor: 'white' });
    expect(await newBlack.next()).toMatchObject(cleared);

    newWhite.send({ type: 'move', from: 'e2', to: 'e4' });
    expect(await newBlack.next()).toMatchObject({
      game: { status: 'active', moves: [{ san: 'e4' }] },
    });
  });

  it('the old game id is gone: connecting to it → 4404', async () => {
    const pair = await playingPair();
    await startRematch(pair);

    const late = await connect(pair.gameId, pair.alice.cookie);

    expect((await late.closed).code).toBe(CLOSE_CODES.GAME_NOT_FOUND);
  });

  it('before the game is over → GAME_NOT_FINISHED', async () => {
    const { white } = await playingPair();

    white.send({ type: 'offer_rematch' });

    expect(await white.next()).toMatchObject({ type: 'error', code: 'GAME_NOT_FINISHED' });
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

describe('rematch window over WebSocket', () => {
  /** Read messages until one matches (at most `limit`); fails the test if none does. */
  async function nextWhere(
    client: TestClient,
    matches: (message: Message) => boolean,
    limit = 5,
  ): Promise<Message> {
    for (let i = 0; i < limit; i++) {
      const message = await client.next();
      if (matches(message)) return message;
    }
    throw new Error(`no matching message in the next ${limit}`);
  }

  const rematchClosed = (message: Message) =>
    (message as { game?: { rematch?: { closed?: boolean } } }).game?.rematch?.closed === true;

  it('both players still on the page → the finished game stays (rematch possible)', async () => {
    const pair = await playingPair();
    const { gameId, white } = pair;
    await actAndRead(pair, white, { type: 'resign' });

    const res = await request(server).get(`/games/${gameId}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'finished', rematch: { closed: false } });
  });

  it('a player leaving after the game → the other is told rematch.closed, then closed with 4000', async () => {
    const pair = await playingPair();
    const { gameId, white, black } = pair;
    await actAndRead(pair, white, { type: 'resign' });

    black.ws.close();

    expect(await nextWhere(white, rematchClosed)).toMatchObject({
      type: 'game_state',
      game: { status: 'finished', rematch: { offeredBy: null, closed: true } },
    });
    expect(await white.closed).toEqual(GAME_ENDED);
    expect((await request(server).get(`/games/${gameId}`)).status).toBe(404);
  });

  it('the game ending while a player is away → the window closes at once; 4000', async () => {
    const pair = await playingPair();
    const { gameId, white, black } = pair;
    await actAndRead(pair, white, { type: 'move', from: 'e2', to: 'e4' });
    black.ws.close();
    await white.nextPresence(); // connected: false

    white.send({ type: 'resign' });

    expect(await nextWhere(white, rematchClosed)).toMatchObject({
      game: { result: { winner: 'black', reason: 'resignation' } },
    });
    expect(await white.closed).toEqual(GAME_ENDED);
    expect((await request(server).get(`/games/${gameId}`)).status).toBe(404);
  });

  it('the window running out with both still there → both get rematch.closed, then 4000', async () => {
    const pair = await playingPair();
    const { gameId, white, black } = pair;
    await actAndRead(pair, white, { type: 'resign' });

    closeFinishedGame(gameId); // what the REMATCH_WINDOW_MS timer runs

    for (const client of [white, black]) {
      expect(await client.next()).toMatchObject({ game: { rematch: { closed: true } } });
      expect(await client.closed).toEqual(GAME_ENDED);
    }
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

    expect(removeStaleWaitingGames(Date.now() + WAITING_GAME_TTL_MS + 1)).toBe(1);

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

  it('a player can have 10 connections; the 11th is closed with 4429, the others stay open', async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, 'white');
    const tabs: TestClient[] = [];
    for (let i = 0; i < 10; i++) tabs.push(await authenticatedClient(alice, gameId));

    const eleventh = await connect(gameId, alice.cookie);

    expect(await eleventh.closed).toEqual({
      code: CLOSE_CODES.TOO_MANY_REQUESTS,
      reason: 'Too many connections',
    });
    expect(tabs.every((tab) => tab.ws.readyState === WebSocket.OPEN)).toBe(true);
  });

  it('the limit is per player: another player connects; closing a tab frees its place', async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, 'white');
    const tabs: TestClient[] = [];
    for (let i = 0; i < 10; i++) tabs.push(await authenticatedClient(alice, gameId));

    await connectToOwnGame(); // someone else: not limited by Alice's

    tabs[0]!.ws.close();
    await tabs[0]!.closed;
    await wait(50); // the server has handled the close too
    await authenticatedClient(alice, gameId);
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
   * The shared HTTP server with a fast heartbeat (the shared WebSocket server checks every 10 s)
   * until stop(). It replaces the shared WebSocket server for the test, not runs next to it: both
   * would follow the same games, and one without the players would end a finished game's rematch
   * window (no one present there) and remove the game.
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

  /** A player signed in on two devices (two sessions), and a game of theirs. */
  /** A player in a game, and their sign-in on another device (which ends the first session). */
  async function signInElsewhere(player: TestPlayer) {
    return (await createSessionFor(player.playerId)).cookie;
  }

  it('messages are handled after the end time too: only the heartbeat checks the session', async () => {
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
    await request(server).post(`/games/${gameId}/join`).set('Cookie', bob.cookie);
    if (aliceSessionMs !== undefined) {
      const session = storedSessions().find(({ id }) => id === alice.sessionId)!;
      session.expiresAt = new Date(Date.now() + aliceSessionMs);
    }
    const white = await connect(gameId, alice.cookie, base);
    const black = await connect(gameId, bob.cookie, base);
    for (const client of [white, black]) expect((await client.next()).type).toBe('authenticated');
    return { gameId, alice, bob, white, black };
  }

  /**
   * playOn, then Black resigns: the game is finished (both still there: rematch possible).
   * Alice's session ends 1 s after she connects, after the game (the clock isn't moved: days
   * later the finished game would have left memory too).
   */
  const SESSION_MS = 1_000;
  async function finishedOn(base: string, beforeTheEnd?: (alice: TestPlayer) => Promise<void>) {
    const pair = await playOn(base, { aliceSessionMs: SESSION_MS });
    await beforeTheEnd?.(pair.alice);
    pair.black.send({ type: 'resign' });
    await readUntil(pair.white, hasStatus('finished'));
    return pair;
  }

  // PR #163 review: a player in a game may finish it, even if their session runs out meanwhile.
  it('a session that runs out mid-game: the game goes on to the end, then the connection closes', async () => {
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
      expect(await white.closed).toEqual({
        code: CLOSE_CODES.TOKEN_EXPIRED,
        reason: 'Session expired',
      });
      // Bob's session is fine: his connection ends only because Alice left the finished game
      // (no rematch possible, so it leaves memory).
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

  it('a sign-out mid-game still closes at once ("Signed out"); the game goes on', async () => {
    const { alice, gameId, white, black } = await playOn(baseUrl);

    await request(server).post('/auth/logout').set('Cookie', alice.cookie).expect(204);

    expect(await white.closed).toEqual({ code: CLOSE_CODES.TOKEN_EXPIRED, reason: 'Signed out' });
    expect(black.ws.readyState).toBe(WebSocket.OPEN);
    const game = await request(server).get(`/games/${gameId}`);
    expect(game.body.status).toBe('active');
  });

  it('after the game: the heartbeat closes a connection whose session ran out with 4409', async () => {
    const fast = await startFastServer();
    try {
      const { white } = await finishedOn(fast.base);
      expect(white.ws.readyState).toBe(WebSocket.OPEN); // not past its end yet

      expect(await white.closed).toEqual({
        code: CLOSE_CODES.TOKEN_EXPIRED,
        reason: 'Session expired',
      });
    } finally {
      fast.stop();
    }
  });

  it('after the game: a session renewed over HTTP meanwhile keeps its connection', async () => {
    const fast = await startFastServer();
    try {
      // The page's HTTP calls renew the session (7 days from now; it was due within a day)…
      const { white } = await finishedOn(fast.base, async (alice) => {
        await request(server).get('/me').set('Cookie', alice.cookie).expect(200);
      });
      // …so past the end time the connection knew, the heartbeat finds it still good.
      await wait(SESSION_MS + 300);

      expect(white.ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      fast.stop();
    }
  });

  it('after the game: a failed session check keeps the connection (the next heartbeat tries again)', async () => {
    const fast = await startFastServer();
    try {
      const { white: client } = await finishedOn(fast.base);
      const getSession = jest
        .spyOn(getAuth().api, 'getSession')
        .mockRejectedValue(new Error('database unreachable'));

      await wait(SESSION_MS + 300);

      expect(getSession).toHaveBeenCalled();
      expect(client.ws.readyState).toBe(WebSocket.OPEN);
      // Once the check works again, the expired session is closed.
      getSession.mockRestore();
      expect((await client.closed).code).toBe(CLOSE_CODES.TOKEN_EXPIRED);
    } finally {
      fast.stop();
    }
  });

  it("sign-out closes that session's connections with 4409 at once; other players stay", async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, 'white');
    const tabs = [await connect(gameId, alice.cookie), await connect(gameId, alice.cookie)];
    for (const tab of tabs) {
      expect((await tab.next()).type).toBe('authenticated');
      expect((await tab.next()).type).toBe('game_state');
    }
    const { client: bob } = await connectToOwnGame();

    const start = Date.now();
    await request(server).post('/auth/logout').set('Cookie', alice.cookie).expect(204);

    for (const tab of tabs) {
      expect(await tab.closed).toEqual({ code: CLOSE_CODES.TOKEN_EXPIRED, reason: 'Signed out' });
    }
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(bob.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('a sign-in on another device closes the old one mid-game; the new device plays on', async () => {
    const { gameId, white: oldDevice, black, alice } = await playingPair();
    oldDevice.send({ type: 'move', from: 'e2', to: 'e4' });
    expect(await oldDevice.next()).toMatchObject({ type: 'game_state', game: { turn: 'black' } });
    expect(await black.next()).toMatchObject({ type: 'game_state', game: { turn: 'black' } });

    const newCookie = await signInElsewhere(alice);

    expect(await oldDevice.closed).toEqual({
      code: CLOSE_CODES.TOKEN_EXPIRED,
      reason: 'Signed in on another device',
    });
    // One session left: the new device's.
    expect(storedSessions().filter((row) => row.userId === alice.playerId)).toHaveLength(1);
    expect(black.ws.readyState).toBe(WebSocket.OPEN);

    // The new device opens the running game and plays on.
    const newDevice = await enterGame({ ...alice, cookie: newCookie }, gameId);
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
      code: CLOSE_CODES.TOKEN_EXPIRED,
      reason: 'Signed in on another device',
    });
  });

  it("better-auth's own sign-out closes them the same way", async () => {
    const { client, player } = await connectToOwnGame();

    await request(server).post('/api/auth/sign-out').set('Cookie', player.cookie).expect(200);

    expect(await client.closed).toEqual({ code: CLOSE_CODES.TOKEN_EXPIRED, reason: 'Signed out' });
  });

  it("deleting all of a user's sessions at once (sign out everywhere) closes every connection", async () => {
    // better-auth runs the hook for each deleted session.
    const player = await createTestPlayer();
    const gameId = await createGame(player, 'white');
    const tabs = [await connect(gameId, player.cookie), await connect(gameId, player.cookie)];
    for (const tab of tabs) expect((await tab.next()).type).toBe('authenticated');
    const context = await testAuth.$context;

    await context.internalAdapter.deleteUserSessions(player.playerId);

    for (const tab of tabs) {
      expect(await tab.closed).toEqual({
        code: CLOSE_CODES.TOKEN_EXPIRED,
        reason: 'Session ended',
      });
    }
  });

  it('an admin ban closes the player\'s connections at once, mid-game, with "Account suspended" (#133)', async () => {
    const { white, black, alice } = await playingPair();
    const admin = await createTestAdmin();

    await request(server)
      .post(`/admin/users/${alice.name}/ban`)
      .set('Cookie', admin.cookie)
      .send({ reason: 'cheating' })
      .expect(200);

    expect(await white.closed).toEqual({
      code: CLOSE_CODES.TOKEN_EXPIRED,
      reason: 'Account suspended',
    });
    expect(black.ws.readyState).toBe(WebSocket.OPEN); // the opponent stays, and wins later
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

  it('an admin ending the sessions closes them with "Session ended" (#133)', async () => {
    const { client, player } = await connectToOwnGame();
    const admin = await createTestAdmin();

    await request(server)
      .post(`/admin/users/${player.name}/end-sessions`)
      .set('Cookie', admin.cookie)
      .expect(204);

    expect(await client.closed).toEqual({
      code: CLOSE_CODES.TOKEN_EXPIRED,
      reason: 'Session ended',
    });
  });

  it('after sign-out: that device reconnects → 4401', async () => {
    const player = await createTestPlayer();
    const gameId = await createGame(player, 'white');

    await request(server).post('/auth/logout').set('Cookie', player.cookie).expect(204);

    const again = await connect(gameId, player.cookie);
    expect(await again.closed).toEqual({ code: CLOSE_CODES.AUTH_FAILED, reason: 'Not logged in' });
  });

  it('sign-out without a session cookie closes nobody', async () => {
    const { client: alice } = await connectToOwnGame();

    await request(server).post('/auth/logout').expect(204);

    alice.send(junk);
    expect(await alice.next()).toMatchObject({ code: 'INVALID_MESSAGE' });
  });
});
