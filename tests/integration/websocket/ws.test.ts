/**
 * The WebSocket server, tested with a REAL port and real WebSocket clients
 * (unlike the HTTP tests, a WebSocket needs an actual network connection).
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
import { ACCESS_TOKEN_TTL_MS } from '../../../src/lib/auth/tokens.js';
import { issueTokens } from '../../../src/services/refresh-tokens.service.js';
import { clearUsers } from '../../support/memory-repositories.js';
import { createTestPlayer, type TestPlayer } from '../../support/players.js';
import { clearGames } from '../../../src/services/games.service.js';

let server: Server;
let wsServer: WebSocketServerHandle;
let wsUrl: string;
const openClients: WebSocket[] = [];

beforeAll(async () => {
  server = createServer(createApp());
  wsServer = attachWebSocketServer(server);
  server.listen(0); // 0 = any free port
  await once(server, 'listening');
  wsUrl = `ws://localhost:${(server.address() as AddressInfo).port}/ws`;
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

/** Connect with this session cookie (none: like a browser that isn't logged in). */
async function connect(cookie?: string, url = wsUrl): Promise<TestClient> {
  const ws = new WebSocket(url, {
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

/** A connected client whose cookie was accepted. */
async function authenticatedClient(player: TestPlayer): Promise<TestClient> {
  const client = await connect(player.cookie);
  expect((await client.next()).type).toBe('authenticated');
  return client;
}

async function createGame(player: TestPlayer, color: 'white' | 'black'): Promise<string> {
  const res = await request(server).post('/games').set('Cookie', player.cookie).send({ color });
  return res.body.gameId;
}

// ── tests ────────────────────────────────────────────────────────────────────

describe('authentication (the session cookie)', () => {
  it('a valid cookie → "authenticated" with the player (no id or token in it)', async () => {
    const alice = await createTestPlayer();

    const client = await connect(alice.cookie);

    expect(await client.next()).toEqual({ type: 'authenticated', player: { name: alice.name } });
  });

  it('no cookie → connection closed with 4401', async () => {
    const client = await connect();

    expect(await client.closed).toEqual({ code: CLOSE_CODES.AUTH_FAILED, reason: 'Not logged in' });
  });

  it('an unknown token → connection closed with 4401', async () => {
    const client = await connect('qc_access=not-a-real-token');

    expect(await client.closed).toEqual({
      code: CLOSE_CODES.AUTH_FAILED,
      reason: 'Unknown or expired session',
    });
  });

  it('a bad access token next to a refresh token → 4409: renew, then connect again', async () => {
    const client = await connect('qc_access=expired; qc_refresh=x');

    expect((await client.closed).code).toBe(CLOSE_CODES.TOKEN_EXPIRED);
  });
});

describe('bad messages after authentication', () => {
  it('invalid JSON → error INVALID_MESSAGE, connection stays open', async () => {
    const alice = await createTestPlayer();
    const client = await authenticatedClient(alice);

    client.send('this is not json');

    expect(await client.next()).toMatchObject({ type: 'error', code: 'INVALID_MESSAGE' });
    expect(client.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('unknown type → error INVALID_MESSAGE with details', async () => {
    const alice = await createTestPlayer();
    const client = await authenticatedClient(alice);

    client.send({ type: 'dance' });

    expect(await client.next()).toMatchObject({
      type: 'error',
      code: 'INVALID_MESSAGE',
      details: [expect.objectContaining({ path: 'type' })],
    });
  });
});

describe('enter_game', () => {
  it('a player entering their game → game_state with yourColor', async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, 'black');
    const client = await authenticatedClient(alice);

    client.send({ type: 'enter_game', gameId });

    expect(await client.next()).toMatchObject({
      type: 'game_state',
      yourColor: 'black',
      game: { gameId, status: 'waiting', white: null },
    });
  });

  it('unknown game → error GAME_NOT_FOUND', async () => {
    const alice = await createTestPlayer();
    const client = await authenticatedClient(alice);

    client.send({ type: 'enter_game', gameId: 'ABCDEFGH' });

    expect(await client.next()).toMatchObject({ type: 'error', code: 'GAME_NOT_FOUND' });
  });

  it("someone else's game → error NOT_A_PLAYER", async () => {
    const alice = await createTestPlayer();
    const mallory = await createTestPlayer();
    const gameId = await createGame(alice, 'white');
    const client = await authenticatedClient(mallory);

    client.send({ type: 'enter_game', gameId });

    expect(await client.next()).toMatchObject({ type: 'error', code: 'NOT_A_PLAYER' });
  });
});

describe('live updates', () => {
  it('the creator is told when the opponent joins', async () => {
    const alice = await createTestPlayer();
    const bob = await createTestPlayer();
    const gameId = await createGame(alice, 'white');

    const aliceClient = await authenticatedClient(alice);
    aliceClient.send({ type: 'enter_game', gameId });
    expect((await aliceClient.next()).type).toBe('game_state'); // waiting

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
 * Alice (white) and Bob (black) in an active game, both connected and in the room.
 * All presence messages of the setup are read, so tests start with empty presence queues.
 */
async function playingPair() {
  const alice = await createTestPlayer();
  const bob = await createTestPlayer();
  const gameId = await createGame(alice, 'white');
  await request(server).post(`/games/${gameId}/join`).set('Cookie', bob.cookie);

  const white = await authenticatedClient(alice);
  white.send({ type: 'enter_game', gameId });
  expect((await white.next()).type).toBe('game_state');
  expect(await white.nextPresence()).toEqual({ type: 'opponent_presence', connected: false });

  const black = await authenticatedClient(bob);
  black.send({ type: 'enter_game', gameId });
  expect((await black.next()).type).toBe('game_state');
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
    const { gameId, white, black } = await playingPair();

    white.send({ type: 'move', gameId, from: 'e2', to: 'e4' });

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
    const { gameId, white, black } = await playingPair();

    white.send({ type: 'move', gameId, from: 'e2', to: 'e4' });
    const afterWhite = (await black.next()) as unknown as ClockMessage;
    await white.next();
    // Black's clock started a few real milliseconds before the message was created.
    expect(afterWhite.game.clock.running).toBe('black');
    expect(afterWhite.game.clock.whiteMs).toBe(600_000);
    expect(afterWhite.game.clock.blackMs).toBeGreaterThan(599_000);

    // Black "thinks" for 25 ms (timers can fire a millisecond early, hence the margin below).
    await new Promise((resolve) => setTimeout(resolve, 25));
    black.send({ type: 'move', gameId, from: 'e7', to: 'e5' });
    const afterBlack = (await white.next()) as unknown as ClockMessage;
    expect(afterBlack.game.clock.running).toBe('white');
    expect(afterBlack.game.clock.blackMs).toBeLessThanOrEqual(600_000 - 20); // first move cost time

    // The browser never sees the server's internal bookkeeping.
    expect(JSON.stringify(afterBlack)).not.toContain('runningSince');
  });

  it('the opponent replies; the move list grows', async () => {
    const { gameId, white, black } = await playingPair();

    white.send({ type: 'move', gameId, from: 'e2', to: 'e4' });
    await white.next();
    await black.next();
    black.send({ type: 'move', gameId, from: 'e7', to: 'e5' });

    const message = (await white.next()) as unknown as {
      game: { moves: { san: string }[]; turn: string };
    };
    expect(message.game.moves.map((m) => m.san)).toEqual(['e4', 'e5']);
    expect(message.game.turn).toBe('white');
  });

  it('out of turn → NOT_YOUR_TURN to the sender only', async () => {
    const { gameId, white, black } = await playingPair();

    black.send({ type: 'move', gameId, from: 'e7', to: 'e5' });
    expect(await black.next()).toMatchObject({ type: 'error', code: 'NOT_YOUR_TURN' });

    // White received nothing: its next message is the result of its own move.
    white.send({ type: 'move', gameId, from: 'd2', to: 'd4' });
    expect(await white.next()).toMatchObject({ type: 'game_state', game: { turn: 'black' } });
  });

  it('illegal move → ILLEGAL_MOVE', async () => {
    const { gameId, white } = await playingPair();

    white.send({ type: 'move', gameId, from: 'e2', to: 'e5' });

    expect(await white.next()).toMatchObject({
      type: 'error',
      code: 'ILLEGAL_MOVE',
      message: 'e2-e5 is not a legal move',
    });
  });

  it('badly formed square → INVALID_MESSAGE', async () => {
    const { gameId, white } = await playingPair();

    white.send({ type: 'move', gameId, from: 'z9', to: 'e4' });

    expect(await white.next()).toMatchObject({
      type: 'error',
      code: 'INVALID_MESSAGE',
      details: [expect.objectContaining({ path: 'from' })],
    });
  });

  it('a move before the opponent joined → GAME_NOT_ACTIVE', async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, 'white');
    const client = await authenticatedClient(alice);

    client.send({ type: 'move', gameId, from: 'e2', to: 'e4' });

    expect(await client.next()).toMatchObject({ type: 'error', code: 'GAME_NOT_ACTIVE' });
  });

  it('a checkmating move → both players receive the finished game', async () => {
    const { gameId, white, black } = await playingPair();
    const line = [
      [white, 'f2', 'f3'],
      [black, 'e7', 'e5'],
      [white, 'g2', 'g4'],
      [black, 'd8', 'h4'],
    ] as const;

    let last: Message | undefined;
    for (const [player, from, to] of line) {
      player.send({ type: 'move', gameId, from, to });
      last = await white.next();
      await black.next();
    }

    expect(last).toMatchObject({
      game: { status: 'finished', result: { winner: 'black', reason: 'checkmate' } },
    });
  });

  it('a move without enter_game still returns the new state to the mover', async () => {
    const alice = await createTestPlayer();
    const bob = await createTestPlayer();
    const gameId = await createGame(alice, 'white');
    await request(server).post(`/games/${gameId}/join`).set('Cookie', bob.cookie);
    const client = await authenticatedClient(alice);

    client.send({ type: 'move', gameId, from: 'e2', to: 'e4' });

    expect(await client.next()).toMatchObject({ type: 'game_state', game: { turn: 'black' } });
  });
});

describe('resign', () => {
  it('both players receive the finished game; the opponent wins', async () => {
    const { gameId, white, black } = await playingPair();

    black.send({ type: 'resign', gameId });

    const expected = { status: 'finished', result: { winner: 'white', reason: 'resignation' } };
    expect(await black.next()).toMatchObject({ type: 'game_state', game: expected });
    expect(await white.next()).toMatchObject({ type: 'game_state', game: expected });
  });

  it('after the end, any action → GAME_OVER', async () => {
    const { gameId, white, black } = await playingPair();
    black.send({ type: 'resign', gameId });
    await black.next();
    await white.next();

    white.send({ type: 'offer_draw', gameId });

    expect(await white.next()).toMatchObject({ type: 'error', code: 'GAME_OVER' });
  });

  it('missing gameId → INVALID_MESSAGE', async () => {
    const { white } = await playingPair();

    white.send({ type: 'resign' });

    expect(await white.next()).toMatchObject({
      type: 'error',
      code: 'INVALID_MESSAGE',
      details: [expect.objectContaining({ path: 'gameId' })],
    });
  });
});

describe('draw offers', () => {
  /** 1. e4 e5 played: White to move, draws allowed. */
  async function openedPair() {
    const pair = await playingPair();
    const { gameId, white, black } = pair;
    await actAndRead(pair, white, { type: 'move', gameId, from: 'e2', to: 'e4' });
    await actAndRead(pair, black, { type: 'move', gameId, from: 'e7', to: 'e5' });
    return pair;
  }

  it('before the first move → DRAW_TOO_EARLY to the sender only', async () => {
    const { gameId, white, black } = await playingPair();

    white.send({ type: 'offer_draw', gameId });
    expect(await white.next()).toMatchObject({ type: 'error', code: 'DRAW_TOO_EARLY' });

    // Black received nothing: its next message is the result of White's first move.
    white.send({ type: 'move', gameId, from: 'e2', to: 'e4' });
    expect(await black.next()).toMatchObject({
      type: 'game_state',
      game: { moves: [expect.objectContaining({ san: 'e4' })], drawOffer: null },
    });
  });

  it('offer → both see drawOffer; accept → both see draw_agreed', async () => {
    const { gameId, white, black } = await openedPair();

    white.send({ type: 'offer_draw', gameId });
    expect(await white.next()).toMatchObject({ game: { drawOffer: 'white' } });
    expect(await black.next()).toMatchObject({ game: { drawOffer: 'white' } });

    black.send({ type: 'accept_draw', gameId });
    const expected = {
      status: 'finished',
      drawOffer: null,
      result: { winner: null, reason: 'draw_agreed' },
    };
    expect(await black.next()).toMatchObject({ game: expected });
    expect(await white.next()).toMatchObject({ game: expected });
  });

  it('decline → both see the offer cleared, the game goes on', async () => {
    const { gameId, white, black } = await openedPair();
    white.send({ type: 'offer_draw', gameId });
    await white.next();
    await black.next();

    black.send({ type: 'decline_draw', gameId });

    const expected = { game: { status: 'active', drawOffer: null } };
    expect(await black.next()).toMatchObject(expected);
    expect(await white.next()).toMatchObject(expected);
  });

  it('errors go to the sender only: DRAW_ALREADY_OFFERED, NO_DRAW_OFFER', async () => {
    const { gameId, white, black } = await openedPair();

    black.send({ type: 'accept_draw', gameId });
    expect(await black.next()).toMatchObject({ type: 'error', code: 'NO_DRAW_OFFER' });

    white.send({ type: 'offer_draw', gameId });
    await white.next();
    expect(await black.next()).toMatchObject({ game: { drawOffer: 'white' } });

    white.send({ type: 'offer_draw', gameId });
    expect(await white.next()).toMatchObject({ type: 'error', code: 'DRAW_ALREADY_OFFERED' });

    // Black received nothing for either error: its next message is its own decline's result.
    black.send({ type: 'decline_draw', gameId });
    expect(await black.next()).toMatchObject({ type: 'game_state', game: { drawOffer: null } });
  });
});

describe('opponent presence and reconnecting', () => {
  it('entering alone → told the opponent is not connected', async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, 'white');
    const client = await authenticatedClient(alice);

    client.send({ type: 'enter_game', gameId });
    await client.next();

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

    const blackAgain = await authenticatedClient(bob);
    blackAgain.send({ type: 'enter_game', gameId });

    expect(await blackAgain.next()).toMatchObject({
      game: { disconnectMsLeft: { white: null, black: null } },
    });
    expect(await white.next()).toMatchObject({
      game: { disconnectMsLeft: { white: null, black: null } },
    });
  });

  it('reconnecting = auth + enter_game: full state, and both sides told', async () => {
    const { gameId, white, black, bob } = await playingPair();
    white.send({ type: 'move', gameId, from: 'e2', to: 'e4' });
    await white.next();
    await black.next();

    black.ws.close();
    await white.nextPresence(); // connected: false

    const blackAgain = await authenticatedClient(bob);
    blackAgain.send({ type: 'enter_game', gameId });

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

    const blackTab2 = await authenticatedClient(bob);
    blackTab2.send({ type: 'enter_game', gameId });
    await blackTab2.next();
    await blackTab2.nextPresence();

    black.ws.close(); // tab 1 closes; tab 2 is still open
    await once(black.ws, 'close');

    // A round trip through the server, so the close above has certainly been handled.
    white.send({ type: 'move', gameId, from: 'e2', to: 'e4' });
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

describe('rematch over WebSocket', () => {
  it('offer → accept: both learn the new game id; colors are swapped there', async () => {
    const pair = await playingPair();
    const { gameId, white, black, alice } = pair;
    await actAndRead(pair, white, { type: 'resign', gameId });

    expect(await actAndRead(pair, white, { type: 'offer_rematch', gameId })).toMatchObject({
      game: { rematch: { offeredBy: 'white', nextGameId: null } },
    });
    const state = (await actAndRead(pair, black, {
      type: 'accept_rematch',
      gameId,
    })) as unknown as {
      game: { rematch: { nextGameId: string } };
    };
    const nextGameId = state.game.rematch.nextGameId;
    expect(nextGameId).toEqual(expect.any(String));

    const aliceAgain = await authenticatedClient(alice);
    aliceAgain.send({ type: 'enter_game', gameId: nextGameId });
    expect(await aliceAgain.next()).toMatchObject({
      type: 'game_state',
      yourColor: 'black',
      game: { gameId: nextGameId, status: 'active' },
    });
  });

  it('before the game is over → GAME_NOT_FINISHED', async () => {
    const { gameId, white } = await playingPair();

    white.send({ type: 'offer_rematch', gameId });

    expect(await white.next()).toMatchObject({ type: 'error', code: 'GAME_NOT_FINISHED' });
  });
});

describe('the removed activity check', () => {
  it("'still_here' is no longer a message → INVALID_MESSAGE; the game has no inactivity timer", async () => {
    const pair = await playingPair();
    const { gameId, white } = pair;
    const state = await actAndRead(pair, white, { type: 'move', gameId, from: 'e2', to: 'e4' });
    expect(state.game).not.toHaveProperty('inactivityMsLeft');

    white.send({ type: 'still_here', gameId });

    expect(await white.next()).toMatchObject({ type: 'error', code: 'INVALID_MESSAGE' });
  });
});

describe('the removed takeback (undo)', () => {
  it("'request_takeback' is no longer a message → INVALID_MESSAGE; the game has no takeback state", async () => {
    const pair = await playingPair();
    const { gameId, white } = pair;
    const state = await actAndRead(pair, white, { type: 'move', gameId, from: 'e2', to: 'e4' });
    expect(state.game).not.toHaveProperty('takeback');
    expect(state.game).not.toHaveProperty('takebackMsLeft');

    white.send({ type: 'request_takeback', gameId });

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
    await actAndRead(pair, white, { type: 'resign', gameId });

    const res = await request(server).get(`/games/${gameId}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'finished', rematch: { closed: false } });
  });

  it('a player leaving after the game → the other is told rematch.closed; the game is gone', async () => {
    const pair = await playingPair();
    const { gameId, white, black } = pair;
    await actAndRead(pair, white, { type: 'resign', gameId });

    black.ws.close();

    expect(await nextWhere(white, rematchClosed)).toMatchObject({
      type: 'game_state',
      game: { status: 'finished', rematch: { offeredBy: null, closed: true } },
    });
    expect((await request(server).get(`/games/${gameId}`)).status).toBe(404);
  });

  it('the game ending while a player is away → the window closes at once', async () => {
    const pair = await playingPair();
    const { gameId, white, black } = pair;
    await actAndRead(pair, white, { type: 'move', gameId, from: 'e2', to: 'e4' });
    black.ws.close();
    await white.nextPresence(); // connected: false

    white.send({ type: 'resign', gameId });

    expect(await nextWhere(white, rematchClosed)).toMatchObject({
      game: { result: { winner: 'black', reason: 'resignation' } },
    });
    expect((await request(server).get(`/games/${gameId}`)).status).toBe(404);
  });
});

// GitHub issue #1. The limits are the production values, from tests/setup-env.ts: a burst of 20
// messages, 10 a second, 3 warnings → closed; 10 connections per player. Every other test in this
// file plays normally under them.
describe('limits (GitHub issue #1)', () => {
  const junk = { type: 'dance' }; // answered with INVALID_MESSAGE: one answer per message handled
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('a burst of 25 messages: 20 handled, then RATE_LIMITED once; the rest refill over time', async () => {
    const client = await authenticatedClient(await createTestPlayer());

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
    const client = await authenticatedClient(await createTestPlayer());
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
    const tabs: TestClient[] = [];
    for (let i = 0; i < 10; i++) tabs.push(await authenticatedClient(alice));

    const eleventh = await connect(alice.cookie);

    expect(await eleventh.closed).toEqual({
      code: CLOSE_CODES.TOO_MANY_REQUESTS,
      reason: 'Too many connections',
    });
    expect(tabs.every((tab) => tab.ws.readyState === WebSocket.OPEN)).toBe(true);
  });

  it('the limit is per player: another player connects; closing a tab frees its place', async () => {
    const alice = await createTestPlayer();
    const tabs: TestClient[] = [];
    for (let i = 0; i < 10; i++) tabs.push(await authenticatedClient(alice));

    await authenticatedClient(await createTestPlayer()); // someone else: not limited by Alice's

    tabs[0]!.ws.close();
    await tabs[0]!.closed;
    await wait(50); // the server has handled the close too
    await authenticatedClient(alice);
  });
});

// The access token lasts ACCESS_TOKEN_TTL (15 minutes in the tests). Instead of waiting, the
// tests move the server's clock (Date.now) forward after connecting.
describe('session expiry and logout (GitHub issue #2)', () => {
  const junk = { type: 'dance' }; // answered with INVALID_MESSAGE when handled
  const realNow = Date.now.bind(Date);

  /** From now on Date.now() is `ms` ahead of the real time (replaces an earlier shift). */
  function moveClockForward(ms: number): void {
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + ms);
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** Two logins (devices) of the same new account: their session cookies. */
  async function loginTwice(): Promise<{ player: TestPlayer; devices: [string, string] }> {
    const player = await createTestPlayer();
    const user = { id: player.playerId, username: player.name };
    const cookieOf = ({
      accessToken,
      refreshToken,
    }: {
      accessToken: string;
      refreshToken: string;
    }) => `qc_access=${accessToken}; qc_refresh=${refreshToken}`;
    return {
      player,
      devices: [cookieOf(await issueTokens(user)), cookieOf(await issueTokens(user))],
    };
  }

  it('before the token runs out messages are handled; after, the next one closes with 4409', async () => {
    const client = await authenticatedClient(await createTestPlayer());

    moveClockForward(ACCESS_TOKEN_TTL_MS - 60_000); // 1 minute left
    client.send(junk);
    expect(await client.next()).toMatchObject({ code: 'INVALID_MESSAGE' });

    moveClockForward(ACCESS_TOKEN_TTL_MS + 1_000);
    client.send(junk);

    expect(await client.closed).toEqual({
      code: CLOSE_CODES.TOKEN_EXPIRED,
      reason: 'Access expired',
    });
  });

  it('a move after the token ran out → error TOKEN_EXPIRED first, then 4409; the move is not played', async () => {
    const { gameId, white, black } = await playingPair();

    moveClockForward(ACCESS_TOKEN_TTL_MS + 1_000);
    white.send({ type: 'move', gameId, from: 'e2', to: 'e4' });

    // The error arrives before the close, so the page can drop the move it shows as sent.
    expect(await white.next()).toEqual({
      type: 'error',
      code: 'TOKEN_EXPIRED',
      message: 'Access expired',
    });
    expect(await white.closed).toEqual({
      code: CLOSE_CODES.TOKEN_EXPIRED,
      reason: 'Access expired',
    });

    // White left: Black is told, and the board still has no move.
    expect(await black.nextPresence()).toEqual({ type: 'opponent_presence', connected: false });
    expect(await black.next()).toMatchObject({ type: 'game_state', game: { moves: [] } });
  });

  it('a connection that sends nothing is closed by the heartbeat once the token ran out', async () => {
    // A second server with a fast heartbeat (the shared one checks every 10 s).
    const fastServer = createServer(createApp());
    const fastWs = attachWebSocketServer(fastServer, { heartbeatIntervalMs: 50 });
    fastServer.listen(0);
    await once(fastServer, 'listening');
    const fastUrl = `ws://localhost:${(fastServer.address() as AddressInfo).port}/ws`;
    try {
      const client = await connect((await createTestPlayer()).cookie, fastUrl);
      expect((await client.next()).type).toBe('authenticated');

      moveClockForward(ACCESS_TOKEN_TTL_MS + 1_000);

      expect(await client.closed).toEqual({
        code: CLOSE_CODES.TOKEN_EXPIRED,
        reason: 'Access expired',
      });
    } finally {
      fastWs.close();
      fastServer.close();
    }
  });

  it("logout closes all the user's connections with 4409 at once; another player's stay open", async () => {
    const { devices } = await loginTwice();
    const [device1, device2] = devices;
    const device1Tabs = [await connect(device1), await connect(device1)];
    const device2Tab = await connect(device2);
    for (const tab of [...device1Tabs, device2Tab]) {
      expect((await tab.next()).type).toBe('authenticated');
    }
    const bob = await authenticatedClient(await createTestPlayer());

    const start = Date.now();
    await request(server).post('/auth/logout').set('Cookie', device1).expect(204);

    for (const tab of [...device1Tabs, device2Tab]) {
      expect(await tab.closed).toEqual({ code: CLOSE_CODES.TOKEN_EXPIRED, reason: 'Logged out' });
    }
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(bob.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('after logout: the device that logged out cannot renew, the other device renews and reconnects', async () => {
    const { devices } = await loginTwice();
    const [device1, device2] = devices;
    const device2Tab = await connect(device2);
    expect((await device2Tab.next()).type).toBe('authenticated');

    await request(server).post('/auth/logout').set('Cookie', device1).expect(204);
    await device2Tab.closed;

    // What the frontend does on 4409: renew, then connect again.
    await request(server).post('/auth/refresh').set('Cookie', device1).expect(401);
    const renewed = await request(server).post('/auth/refresh').set('Cookie', device2).expect(204);
    const newCookie = (renewed.headers['set-cookie'] as unknown as string[])
      .map((cookie) => cookie.split(';')[0])
      .join('; ');
    const reconnected = await connect(newCookie);
    expect((await reconnected.next()).type).toBe('authenticated');
  });

  it('logout without a session cookie closes nobody', async () => {
    const alice = await authenticatedClient(await createTestPlayer());

    await request(server).post('/auth/logout').expect(204);

    alice.send(junk);
    expect(await alice.next()).toMatchObject({ code: 'INVALID_MESSAGE' });
  });
});
