/**
 * The WebSocket server's edge cases (#120), next to the main flows in ws.test.ts: the heartbeat,
 * messages that arrive too early or as binary, players in games for Insights, every game action,
 * and unexpected server errors.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import type { WebSocketServerHandle } from '../../../src/websocket/ws-server.js';
import { clearUsers } from '../../support/memory-repositories.js';
import { createTestPlayer, type TestPlayer } from '../../support/players.js';
import { request, TEST_ORIGIN } from '../../support/request.js';

type Message = Record<string, unknown> & { type: string };

// The game manager's actions, passed through unchanged unless a test replaces one (`replaced`).
// Spied on in beforeEach: jest restores every spy after each test (restoreMocks).
const ACTIONS = ['makeMove', 'resign', 'offerDraw', 'acceptDraw', 'declineDraw'] as const;
type Action = (typeof ACTIONS)[number];
const { gameManager } = await import('../../../src/services/game-manager.js');
const replaced: Partial<Record<Action, (...args: unknown[]) => unknown>> = {};
const gamesService = {} as Record<Action, jest.Mock>;
function spyOnActions(): void {
  for (const name of ACTIONS) {
    const real = gameManager[name].bind(gameManager) as (...args: unknown[]) => unknown;
    const spy = jest.spyOn(gameManager, name);
    spy.mockImplementation(((...args: unknown[]) => (replaced[name] ?? real)(...args)) as never);
    gamesService[name] = spy as unknown as jest.Mock;
  }
}

// The session check, which a test can hold open (`authGate`) to act while it is still running.
const players = await import('../../../src/services/players.service.js');
let authGate: Promise<void> | undefined;
// Set to make the next session checks fail, as when the database can't be reached.
let sessionCheckError: Error | undefined;
jest.unstable_mockModule('../../../src/services/players.service.js', () => ({
  ...players,
  readPlayerSession: async (...args: Parameters<typeof players.readPlayerSession>) => {
    if (authGate) await authGate;
    if (sessionCheckError) throw sessionCheckError;
    return players.readPlayerSession(...args);
  },
}));
/** Holds every session check until the returned function is called. */
function holdSessionChecks(): () => void {
  let release!: () => void;
  authGate = new Promise((resolve) => (release = resolve));
  return () => {
    authGate = undefined;
    release();
  };
}
const { createApp } = await import('../../../src/app.js');
const { attachWebSocketServer } = await import('../../../src/websocket/ws-server.js');
const { countPlayersInGames, playerIdsInGames } =
  await import('../../../src/websocket/connections.js');

let server: Server;
let wsServer: WebSocketServerHandle;
let baseUrl: string;
const clients: WebSocket[] = [];

/** A server with its own heartbeat interval (short, so the heartbeat can be tested). */
async function start(heartbeatIntervalMs?: number) {
  server = createServer(createApp());
  wsServer = attachWebSocketServer(server, heartbeatIntervalMs ? { heartbeatIntervalMs } : {});
  server.listen(0);
  await once(server, 'listening');
  baseUrl = `ws://localhost:${(server.address() as AddressInfo).port}`;
}

beforeEach(() => {
  gameManager.clear();
  spyOnActions();
  clearUsers();
});

afterEach(async () => {
  for (const ws of clients.splice(0)) ws.terminate();
  wsServer.close();
  server.close();
  await once(server, 'close');
  for (const name of ACTIONS) delete replaced[name];
  authGate = undefined;
  sessionCheckError = undefined;
});

/** Connects; `messages` collects everything the server sends. */
async function connect(gameId: string, player?: TestPlayer, options: { autoPong?: boolean } = {}) {
  const ws = new WebSocket(`${baseUrl}/ws/games/${gameId}`, {
    origin: TEST_ORIGIN,
    headers: player ? { Cookie: player.cookie } : {},
    ...options,
  });
  clients.push(ws);
  const messages: Message[] = [];
  ws.on('message', (data) => messages.push(JSON.parse(data.toString()) as Message));
  const closed = new Promise<{ code: number }>((resolve) =>
    ws.on('close', (code) => resolve({ code })),
  );
  await once(ws, 'open');
  const waitFor = async (type: string) => {
    for (let i = 0; i < 200; i++) {
      const found = messages.find((m) => m.type === type);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`no ${type} message; got ${messages.map((m) => m.type).join(', ')}`);
  };
  return { ws, messages, closed, waitFor };
}

async function createGame(player: TestPlayer) {
  const res = await request(server)
    .post('/games')
    .set('Cookie', player.cookie)
    .send({ color: 'white' });
  return res.body.gameId as string;
}

/** Alice (white) and Bob (black) connected to a game that has started. */
async function playing() {
  const alice = await createTestPlayer();
  const bob = await createTestPlayer();
  const gameId = await createGame(alice);
  await request(server).post(`/games/${gameId}/join`).set('Cookie', bob.cookie);
  const white = await connect(gameId, alice);
  const black = await connect(gameId, bob);
  await white.waitFor('game_state');
  await black.waitFor('game_state');
  return { gameId, white, black, alice, bob };
}

describe('heartbeat', () => {
  it('a connection that answers pings stays open', async () => {
    // 250 ms, not 40: a client must answer each ping within one interval, and under the full
    // suite's load a 40 ms window was sometimes missed during setup (#155). 4 rounds are watched.
    await start(250);
    const { white } = await playing();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(white.ws.readyState).toBe(WebSocket.OPEN);
  }, 15_000);

  it('a connection that stops answering is ended', async () => {
    await start(40);
    const alice = await createTestPlayer();
    const gameId = await createGame(alice);
    const silent = await connect(gameId, alice, { autoPong: false });
    await silent.waitFor('authenticated');
    expect((await silent.closed).code).toBe(1006); // terminated, no close frame
  });
});

describe('messages', () => {
  beforeEach(async () => {
    await start();
  });

  // The session check reads the database (#131), so a page that shows the game from HTTP can
  // send a move before 'authenticated' (e.g. right after a reload). Refusing it undid the move
  // on the page (seen in the end-to-end check); it is held and runs once the check succeeds.
  describe('before "authenticated" (the session is still being checked)', () => {
    /** Alice (white) and Bob in a started game; Alice opens a connection whose check is held. */
    async function connectWhileChecking() {
      const alice = await createTestPlayer();
      const bob = await createTestPlayer();
      const gameId = await createGame(alice);
      await request(server).post(`/games/${gameId}/join`).set('Cookie', bob.cookie);
      const release = holdSessionChecks();
      const client = await connect(gameId, alice);
      return { client, release, gameId, alice };
    }

    it('a move is held, then made after the state: no error, the next state has it', async () => {
      const { client, release } = await connectWhileChecking();
      client.ws.send(JSON.stringify({ type: 'move', from: 'e2', to: 'e4' }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(client.messages).toEqual([]); // nothing answered while the check runs
      expect(gamesService.makeMove).not.toHaveBeenCalled();

      release();
      await client.waitFor('opponent_presence');
      for (let i = 0; i < 100 && client.messages.length < 6; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      expect(client.messages.map((m) => m.type)).toEqual([
        'authenticated',
        'game_state', // the state before the move
        'presence', // both players (#220)
        'opponent_presence',
        'game_state', // after the held move
      ]);
      const [before, after] = client.messages.filter((m) => m.type === 'game_state');
      expect(before).toMatchObject({ game: { moves: [] } });
      expect(after).toMatchObject({
        game: { moves: [expect.objectContaining({ from: 'e2', to: 'e4' })] },
      });
    });

    it('held messages run in the order they came', async () => {
      const { client, release } = await connectWhileChecking();
      const calls: string[] = [];
      replaced.offerDraw = () => void calls.push('offerDraw');
      replaced.declineDraw = () => void calls.push('declineDraw');
      replaced.resign = () => void calls.push('resign');
      for (const type of ['offer_draw', 'decline_draw', 'resign']) {
        client.ws.send(JSON.stringify({ type }));
      }
      await new Promise((resolve) => setTimeout(resolve, 50));

      release();
      for (let i = 0; i < 100 && calls.length < 3; i++) await new Promise((r) => setTimeout(r, 10));

      expect(calls).toEqual(['offerDraw', 'declineDraw', 'resign']);
    });

    it('past 10 held messages: NOT_AUTHENTICATED for the rest, the first 10 still run', async () => {
      const { client, release } = await connectWhileChecking();
      let resigns = 0;
      replaced.resign = () => void resigns++;
      for (let i = 0; i < 11; i++) client.ws.send(JSON.stringify({ type: 'resign' }));

      const error = await client.waitFor('error');
      expect(error).toMatchObject({
        code: 'NOT_AUTHENTICATED',
        message: "Wait for 'authenticated' before sending messages",
      });
      release();
      await client.waitFor('authenticated');
      for (let i = 0; i < 100 && resigns < 10; i++) await new Promise((r) => setTimeout(r, 10));
      expect(resigns).toBe(10);
      expect(client.messages.filter((m) => m.type === 'error')).toHaveLength(1);
    });

    // PR #163 review: the check is a database read and can fail. Unhandled, that stopped the
    // whole server (server.ts) and every game on it.
    it('a failed session check closes only that connection (1011) and drops what it held', async () => {
      const unhandled = jest.fn();
      process.on('unhandledRejection', unhandled);
      try {
        const { client, release, gameId, alice } = await connectWhileChecking();
        client.ws.send(JSON.stringify({ type: 'resign' }));
        await new Promise((resolve) => setTimeout(resolve, 50));
        sessionCheckError = new Error('database unreachable');

        release();

        expect(await client.closed).toEqual({ code: 1011 });
        expect(gamesService.resign).not.toHaveBeenCalled();
        expect(client.messages).toEqual([]);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(unhandled).not.toHaveBeenCalled();

        // The server goes on: the next connection is accepted once the database answers.
        sessionCheckError = undefined;
        const again = await connect(gameId, alice);
        await again.waitFor('game_state');
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });

    it('a refused connection drops what it held: nothing runs', async () => {
      const alice = await createTestPlayer();
      const gameId = await createGame(alice);
      const release = holdSessionChecks();
      const client = await connect(gameId); // no cookie: the check refuses it
      client.ws.send(JSON.stringify({ type: 'resign' }));
      await new Promise((resolve) => setTimeout(resolve, 50));

      release();

      expect((await client.closed).code).toBe(4401);
      expect(gamesService.resign).not.toHaveBeenCalled();
      expect(client.messages).toEqual([]);
    });
  });

  it('a player who leaves while the session is being checked: nothing more happens', async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice);
    const release = holdSessionChecks();
    const client = await connect(gameId, alice);
    client.ws.close();
    await client.closed;
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(client.messages).toEqual([]);
    expect(playerIdsInGames().size).toBe(0);
  });

  it('a binary message is refused as invalid', async () => {
    const { white } = await playing();
    white.ws.send(Buffer.from([1, 2, 3]), { binary: true });
    const error = await white.waitFor('error');
    expect(error).toMatchObject({ code: 'INVALID_MESSAGE', message: 'Messages must be JSON text' });
  });

  it('every game action reaches the game: move with promotion, draws', async () => {
    const { white, black } = await playing();
    const calls: string[] = [];
    for (const name of ACTIONS) replaced[name] = () => void calls.push(name);
    for (const type of ['resign', 'offer_draw', 'accept_draw', 'decline_draw']) {
      black.ws.send(JSON.stringify({ type }));
    }
    white.ws.send(JSON.stringify({ type: 'move', from: 'e2', to: 'e4' }));
    white.ws.send(JSON.stringify({ type: 'move', from: 'a7', to: 'a8', promotion: 'q' }));
    for (let i = 0; i < 100 && calls.length < 6; i++) await new Promise((r) => setTimeout(r, 10));
    expect(calls.sort()).toEqual(
      ['acceptDraw', 'declineDraw', 'makeMove', 'makeMove', 'offerDraw', 'resign'].sort(),
    );
    expect(gamesService.makeMove).toHaveBeenCalledWith(expect.any(String), expect.any(String), {
      from: 'a7',
      to: 'a8',
      promotion: 'q',
    });
  });

  it('an unexpected server error answers INTERNAL_ERROR without details', async () => {
    const { black } = await playing();
    replaced.resign = () => {
      throw new TypeError('secret internals');
    };
    black.ws.send(JSON.stringify({ type: 'resign' }));
    const error = await black.waitFor('error');
    expect(error.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(error)).not.toContain('secret internals');
  });
});

describe('players in games (Insights)', () => {
  beforeEach(async () => {
    await start();
  });

  it('counts each player once; opening the game again replaces the connection (#220)', async () => {
    const { alice, bob, gameId } = await playing();
    const again = await connect(gameId, alice);
    await again.waitFor('game_state');
    // The older connection closes (taken over): one connection per player again.
    for (let i = 0; i < 100 && countPlayersInGames().connections > 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(playerIdsInGames()).toEqual(new Set([alice.playerId, bob.playerId]));
    expect(countPlayersInGames()).toEqual({ players: 2, connections: 2 });
  });

  it('a connection still being checked is not a player yet', async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice);
    await connect(gameId); // no cookie: never authenticated
    expect(playerIdsInGames().size).toBe(0);
  });
});
