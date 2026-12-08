/**
 * The WebSocket server, tested with a REAL port and real WebSocket clients
 * (unlike the HTTP tests, a WebSocket needs an actual network connection).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { WebSocket } from 'ws';
import { createApp } from '../../../src/app.js';
import { createLoginToken } from '../../../src/lib/auth/tokens.js';
import { CLOSE_CODES } from '../../../src/websocket/protocol.js';
import {
  attachWebSocketServer,
  type WebSocketServerHandle,
} from '../../../src/websocket/ws-server.js';
import { createUser } from '../../../src/repositories/users.repository.js';
import { clearUsers } from '../../support/memory-repositories.js';
import { clearGames } from '../../../src/services/games.service.js';
import { clearGuests } from '../../../src/services/guests.service.js';

const AUTH_TIMEOUT_MS = 200;

let server: Server;
let wsServer: WebSocketServerHandle;
let wsUrl: string;
const openClients: WebSocket[] = [];

beforeAll(async () => {
  server = createServer(createApp());
  wsServer = attachWebSocketServer(server, { authTimeoutMs: AUTH_TIMEOUT_MS });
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
  clearGuests();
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

async function connect(): Promise<TestClient> {
  const ws = new WebSocket(wsUrl);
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

async function newGuest(): Promise<{ guestId: string; name: string; token: string }> {
  return (await request(server).post('/guests')).body;
}

/** A connected client that already sent a valid auth. */
async function authenticatedClient(token: string): Promise<TestClient> {
  const client = await connect();
  client.send({ type: 'auth', token });
  expect((await client.next()).type).toBe('authenticated');
  return client;
}

async function createGame(token: string, color: 'white' | 'black'): Promise<string> {
  const res = await request(server)
    .post('/games')
    .set('Authorization', `Bearer ${token}`)
    .send({ color });
  return res.body.gameId;
}

// ── tests ────────────────────────────────────────────────────────────────────

describe('authentication', () => {
  it('a valid guest token → "authenticated" with the player (no token in it)', async () => {
    const alice = await newGuest();
    const client = await connect();

    client.send({ type: 'auth', token: alice.token });

    const message = await client.next();
    expect(message).toEqual({
      type: 'authenticated',
      player: { playerId: alice.guestId, name: alice.name, kind: 'guest' },
    });
  });

  it('an unknown token → connection closed with 4401', async () => {
    const client = await connect();

    client.send({ type: 'auth', token: 'not-a-real-token' });

    expect(await client.closed).toEqual({
      code: CLOSE_CODES.AUTH_FAILED,
      reason: 'Unknown or expired token',
    });
  });

  it('any other first message → connection closed with 4401', async () => {
    const client = await connect();

    client.send({ type: 'enter_game', gameId: 'ABCDEFGH' });

    expect((await client.closed).code).toBe(CLOSE_CODES.AUTH_FAILED);
  });

  it('no auth in time → connection closed with 4408', async () => {
    const client = await connect();

    expect(await client.closed).toEqual({
      code: CLOSE_CODES.AUTH_TIMEOUT,
      reason: 'Authentication timed out',
    });
  });

  it('a second auth → error ALREADY_AUTHENTICATED, connection stays open', async () => {
    const alice = await newGuest();
    const client = await authenticatedClient(alice.token);

    client.send({ type: 'auth', token: alice.token });

    expect(await client.next()).toMatchObject({ type: 'error', code: 'ALREADY_AUTHENTICATED' });
    expect(client.ws.readyState).toBe(WebSocket.OPEN);
  });
});

describe('bad messages after authentication', () => {
  it('invalid JSON → error INVALID_MESSAGE, connection stays open', async () => {
    const alice = await newGuest();
    const client = await authenticatedClient(alice.token);

    client.send('this is not json');

    expect(await client.next()).toMatchObject({ type: 'error', code: 'INVALID_MESSAGE' });
    expect(client.ws.readyState).toBe(WebSocket.OPEN);
  });

  it('unknown type → error INVALID_MESSAGE with details', async () => {
    const alice = await newGuest();
    const client = await authenticatedClient(alice.token);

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
    const alice = await newGuest();
    const gameId = await createGame(alice.token, 'black');
    const client = await authenticatedClient(alice.token);

    client.send({ type: 'enter_game', gameId });

    expect(await client.next()).toMatchObject({
      type: 'game_state',
      yourColor: 'black',
      game: { gameId, status: 'waiting', white: null },
    });
  });

  it('unknown game → error GAME_NOT_FOUND', async () => {
    const alice = await newGuest();
    const client = await authenticatedClient(alice.token);

    client.send({ type: 'enter_game', gameId: 'ABCDEFGH' });

    expect(await client.next()).toMatchObject({ type: 'error', code: 'GAME_NOT_FOUND' });
  });

  it("someone else's game → error NOT_A_PLAYER", async () => {
    const alice = await newGuest();
    const mallory = await newGuest();
    const gameId = await createGame(alice.token, 'white');
    const client = await authenticatedClient(mallory.token);

    client.send({ type: 'enter_game', gameId });

    expect(await client.next()).toMatchObject({ type: 'error', code: 'NOT_A_PLAYER' });
  });
});

describe('live updates', () => {
  it('the creator is told when the opponent joins', async () => {
    const alice = await newGuest();
    const bob = await newGuest();
    const gameId = await createGame(alice.token, 'white');

    const aliceClient = await authenticatedClient(alice.token);
    aliceClient.send({ type: 'enter_game', gameId });
    expect((await aliceClient.next()).type).toBe('game_state'); // waiting

    // Bob joins over HTTP; Alice's open WebSocket receives the new state.
    await request(server).post(`/games/${gameId}/join`).set('Authorization', `Bearer ${bob.token}`);

    expect(await aliceClient.next()).toMatchObject({
      type: 'game_state',
      yourColor: 'white',
      game: { status: 'active', black: { playerId: bob.guestId, name: bob.name } },
    });
  });
});

/**
 * Alice (white) and Bob (black) in an active game, both connected and in the room.
 * All presence messages of the setup are read, so tests start with empty presence queues.
 */
async function playingPair() {
  const alice = await newGuest();
  const bob = await newGuest();
  const gameId = await createGame(alice.token, 'white');
  await request(server).post(`/games/${gameId}/join`).set('Authorization', `Bearer ${bob.token}`);

  const white = await authenticatedClient(alice.token);
  white.send({ type: 'enter_game', gameId });
  expect((await white.next()).type).toBe('game_state');
  expect(await white.nextPresence()).toEqual({ type: 'opponent_presence', connected: false });

  const black = await authenticatedClient(bob.token);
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
    const alice = await newGuest();
    const gameId = await createGame(alice.token, 'white');
    const client = await authenticatedClient(alice.token);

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
    const alice = await newGuest();
    const bob = await newGuest();
    const gameId = await createGame(alice.token, 'white');
    await request(server).post(`/games/${gameId}/join`).set('Authorization', `Bearer ${bob.token}`);
    const client = await authenticatedClient(alice.token);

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
    const alice = await newGuest();
    const gameId = await createGame(alice.token, 'white');
    const client = await authenticatedClient(alice.token);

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

    const blackAgain = await authenticatedClient(bob.token);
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

    const blackAgain = await authenticatedClient(bob.token);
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

    const blackTab2 = await authenticatedClient(bob.token);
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

    const aliceAgain = await authenticatedClient(alice.token);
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

describe('logged-in players', () => {
  beforeEach(() => {
    clearUsers();
  });

  it('a login token → "authenticated" as a user, and the account can play', async () => {
    // Created directly (no bcrypt): this test is about the token, not the password.
    const user = await createUser({
      username: 'carol',
      email: 'carol@example.com',
      passwordHash: 'not-used',
    });
    const token = await createLoginToken(user.id);
    const client = await connect();

    client.send({ type: 'auth', token });

    expect(await client.next()).toEqual({
      type: 'authenticated',
      player: { playerId: user.id, name: 'carol', kind: 'user' },
    });

    const gameId = await createGame(token, 'white');
    client.send({ type: 'enter_game', gameId });
    expect(await client.next()).toMatchObject({ type: 'game_state', yourColor: 'white' });
  });
});
