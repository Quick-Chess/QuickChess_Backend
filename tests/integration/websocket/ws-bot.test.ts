/**
 * A bot game over a real WebSocket (GitHub issue #60): the player connects, plays, and receives
 * the bot's moves as ordinary game_state messages, until the bot mates them (the scenario of the
 * end-to-end test in QuickChess_E2E#14, with BOT_FAKE_LINE's script). And the bot-game rules
 * (#61) as a browser sees them: no draw offers (#185), an error the player alone gets. And
 * hints (#142): request_hint → the new count in game_state, then 'hint' to that connection only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { createApp } from '../../../src/app.js';
import {
  FakeEngine,
  fakeLineScript,
  resolveBotStrength,
  setEngine,
} from '../../../src/engine/index.js';
import { EngineBusyError, type Engine } from '../../../src/engine/types.js';
import { startBotHints } from '../../../src/services/bot-hints.service.js';
import { startBotPlayer } from '../../../src/services/bot-player.service.js';
import { setBotGamesEnabled } from '../../../src/services/bots.service.js';
import { waitForGameSaves } from '../../../src/services/game-records.service.js';
import { gameManager } from '../../../src/services/game-manager.js';
import { CLOSE_CODES } from '../../../src/websocket/protocol.js';
import {
  attachWebSocketServer,
  type WebSocketServerHandle,
} from '../../../src/websocket/ws-server.js';
import { clearSavedGames, clearUsers, savedGames } from '../../support/memory-repositories.js';
import { createTestPlayer } from '../../support/players.js';
import { request, TEST_ORIGIN } from '../../support/request.js';

type Message = Record<string, unknown> & { type: string };
interface GameState {
  status: string;
  turn: string;
  moves: { san: string }[];
  result: unknown;
  bot: unknown;
  black: unknown;
  disconnectMsLeft: unknown;
}

let server: Server;
let wsServer: WebSocketServerHandle;
let baseUrl: string;
let stopBotPlayer: () => void;
let stopBotHints: () => void;
const clients: WebSocket[] = [];

beforeAll(async () => {
  server = createServer(createApp());
  wsServer = attachWebSocketServer(server);
  server.listen(0);
  await once(server, 'listening');
  baseUrl = `ws://localhost:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const ws of clients) ws.terminate();
  wsServer.close();
  server.close();
  await once(server, 'close');
});

beforeEach(() => {
  gameManager.clear();
  clearUsers();
  setEngine(new FakeEngine(fakeLineScript(['e7e5', 'd8h4'])));
  stopBotPlayer = startBotPlayer();
  stopBotHints = startBotHints();
});

afterEach(() => {
  stopBotHints();
  stopBotPlayer();
  setEngine(undefined);
  setBotGamesEnabled(undefined);
});

/** Connect and collect every message; `waitFor` resolves with the first one that matches. */
async function connect(gameId: string, cookie: string) {
  const ws = new WebSocket(`${baseUrl}/ws/games/${gameId}`, {
    origin: TEST_ORIGIN,
    headers: { Cookie: cookie },
  });
  clients.push(ws);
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
  const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
  await once(ws, 'open');
  return {
    received,
    closed,
    send: (message: unknown) => ws.send(JSON.stringify(message)),
    waitFor(match: (m: Message) => boolean): Promise<Message> {
      const found = received.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve) => waiters.push({ match, resolve }));
    },
  };
}

const stateWith = (check: (game: GameState) => boolean) => (message: Message) =>
  message.type === 'game_state' && check(message.game as GameState);

describe('a bot game over the WebSocket', () => {
  it('the player plays, the bot answers in game_state, and mates (Fool’s mate)', async () => {
    const alice = await createTestPlayer();
    const strength = resolveBotStrength(
      { level: 1 },
      { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 },
    );
    const { gameId } = gameManager.createBotGame(alice, 'white', strength, null);
    const client = await connect(gameId, alice.cookie);

    const first = await client.waitFor((m) => m.type === 'game_state');
    expect(first).toMatchObject({
      yourColor: 'white',
      game: {
        status: 'active',
        black: { name: 'Stockfish · Level 1' },
        bot: { color: 'black', name: 'Stockfish · Level 1', level: 1, elo: 400 },
        takebacks: 0,
      },
    });
    // The bot is always "there": no disconnected opponent, no countdown for it.
    expect(await client.waitFor((m) => m.type === 'opponent_presence')).toEqual({
      type: 'opponent_presence',
      connected: true,
    });
    expect((first.game as GameState).disconnectMsLeft).toEqual({ white: null, black: null });

    client.send({ type: 'move', from: 'f2', to: 'f3' });
    await client.waitFor(stateWith((game) => game.moves.length === 2 && game.turn === 'white'));
    client.send({ type: 'move', from: 'g2', to: 'g4' });
    const end = await client.waitFor(stateWith((game) => game.status === 'finished'));
    expect(end.game).toMatchObject({
      result: { winner: 'black', reason: 'checkmate' },
      moves: [{ san: 'f3' }, { san: 'e5' }, { san: 'g4' }, { san: 'Qh4#' }],
    });

    // Like every game (GitHub issue #177): the connection closes right after the final state.
    expect(await client.closed).toBe(CLOSE_CODES.GAME_ENDED);
    // Nothing sent to the browser carries the bot's id or engine output.
    const everything = JSON.stringify(client.received);
    expect(everything).not.toContain('bot:stockfish');
    expect(everything).not.toMatch(/evalCp|pv|uciMove/);

    // The finished game is in the player's history as a loss against the bot.
    await waitForGameSaves();
    const res = await request(server).get(`/me/past-games/${gameId}`).set('Cookie', alice.cookie);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      outcome: 'loss',
      bot: { color: 'black', level: 1 },
      black: { name: 'Stockfish · Level 1' },
    });
  });

  it('draw messages are refused with NO_DRAW_IN_BOT_GAME; the game goes on (#185)', async () => {
    const alice = await createTestPlayer();
    const strength = resolveBotStrength(
      { level: 1 },
      { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 },
    );
    const { gameId } = gameManager.createBotGame(alice, 'white', strength, null);
    const client = await connect(gameId, alice.cookie);
    await client.waitFor((m) => m.type === 'game_state');
    client.send({ type: 'move', from: 'e2', to: 'e4' });
    await client.waitFor(stateWith((game) => game.moves.length === 2));
    const statesBefore = client.received.filter((m) => m.type === 'game_state').length;

    for (const type of ['offer_draw', 'accept_draw', 'decline_draw']) {
      const sentAt = client.received.length;
      client.send({ type });
      const error = await client.waitFor(
        (m) => client.received.indexOf(m) >= sentAt && m.type === 'error',
      );
      expect(error).toMatchObject({ code: 'NO_DRAW_IN_BOT_GAME' });
    }

    // No game_state for a refused message: nothing changed. The game still plays on.
    expect(client.received.filter((m) => m.type === 'game_state')).toHaveLength(statesBefore);
    client.send({ type: 'move', from: 'd2', to: 'd4' });
    const after = await client.waitFor(stateWith((game) => game.moves.length === 4));
    expect(after.game).toMatchObject({ status: 'active', drawOffer: null });
  });

  it('a takeback over the WebSocket, then the game goes on to the end; the saved game has the final line (#94)', async () => {
    clearSavedGames();
    const alice = await createTestPlayer();
    const strength = resolveBotStrength(
      { level: 1 },
      { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 },
    );
    const { gameId } = gameManager.createBotGame(alice, 'white', strength, null);
    const client = await connect(gameId, alice.cookie);
    await client.waitFor((m) => m.type === 'game_state');

    // Nothing to take back yet.
    client.send({ type: 'takeback' });
    expect(await client.waitFor((m) => m.type === 'error')).toMatchObject({
      code: 'TAKEBACK_NOT_AVAILABLE',
    });

    client.send({ type: 'move', from: 'a2', to: 'a3' });
    await client.waitFor(stateWith((game) => game.moves.length === 2));
    client.send({ type: 'takeback' });
    const takenBack = await client.waitFor(
      (m) => m.type === 'game_state' && (m.game as { takebacks: number }).takebacks === 1,
    );
    expect(takenBack.game).toMatchObject({
      moves: [],
      takebacks: 1,
      assisted: true,
      turn: 'white',
    });

    // Fool's mate after all: the bot's line starts again from the start. (Only states sent
    // after the takeback count: an earlier one also had 2 moves.)
    const mark = client.received.length;
    client.send({ type: 'move', from: 'f2', to: 'f3' });
    await client.waitFor(
      (m) => client.received.indexOf(m) >= mark && stateWith((game) => game.moves.length === 2)(m),
    );
    client.send({ type: 'move', from: 'g2', to: 'g4' });
    const end = await client.waitFor(stateWith((game) => game.status === 'finished'));
    expect(end.game).toMatchObject({
      result: { winner: 'black', reason: 'checkmate' },
      moves: [{ san: 'f3' }, { san: 'e5' }, { san: 'g4' }, { san: 'Qh4#' }],
    });

    await waitForGameSaves();
    const saved = savedGames().find((entry) => entry.game.id === gameId);
    expect(saved?.game).toMatchObject({ moveCount: 4, takebackCount: 1, assisted: true });
    expect(saved?.moves.map((move) => move.san)).toEqual(['f3', 'e5', 'g4', 'Qh4#']);
  });

  it('started with POST /games/bot, played to checkmate, saved under opponent=bot (#62)', async () => {
    setBotGamesEnabled(true);
    const alice = await createTestPlayer();
    const created = await request(server)
      .post('/games/bot')
      .set('Cookie', alice.cookie)
      .send({ level: 2, color: 'white' });
    expect(created.status).toBe(201);
    const gameId = created.body.gameId as string;
    const client = await connect(gameId, alice.cookie);
    await client.waitFor((m) => m.type === 'game_state');

    client.send({ type: 'move', from: 'f2', to: 'f3' });
    await client.waitFor(stateWith((game) => game.moves.length === 2));
    client.send({ type: 'move', from: 'g2', to: 'g4' });
    const end = await client.waitFor(stateWith((game) => game.status === 'finished'));
    expect(end.game).toMatchObject({ result: { winner: 'black', reason: 'checkmate' } });
    expect(await client.closed).toBe(CLOSE_CODES.GAME_ENDED);

    await waitForGameSaves();
    const past = (path: string) => request(server).get(path).set('Cookie', alice.cookie);
    const bots = await past('/me/past-games?opponent=bot');
    expect(bots.body).toMatchObject({
      total: 1,
      games: [
        {
          gameId,
          outcome: 'loss',
          opponent: { name: 'Bramble · Level 2' },
          bot: { color: 'black', level: 2 },
          assisted: false,
        },
      ],
    });
    expect((await past('/me/past-games?opponent=human')).body.total).toBe(0);
    expect((await past('/me/stats?opponent=bot')).body).toEqual({
      played: 1,
      wins: 0,
      losses: 1,
      draws: 0,
    });
  });
});

describe('hints over the WebSocket (#142)', () => {
  const level1 = () =>
    resolveBotStrength({ level: 1 }, { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 });
  const isError = (code: string) => (m: Message) => m.type === 'error' && m.code === code;

  /** Alice (White) in a bot game, connected, on her first move. */
  async function botGame() {
    const alice = await createTestPlayer();
    const { gameId } = gameManager.createBotGame(alice, 'white', level1(), null);
    const client = await connect(gameId, alice.cookie);
    await client.waitFor((m) => m.type === 'game_state');
    return { alice, gameId, client };
  }

  it("request_hint: the new count in game_state, then 'hint' to that connection only", async () => {
    const { alice, gameId, client } = await botGame();
    const otherTab = await connect(gameId, alice.cookie); // the same player in a second tab
    await otherTab.waitFor((m) => m.type === 'game_state');

    client.send({ type: 'request_hint' });

    const hint = await client.waitFor((m) => m.type === 'hint');
    expect(hint).toEqual({
      type: 'hint',
      from: expect.stringMatching(/^[a-h][1-8]$/),
      to: expect.stringMatching(/^[a-h][1-8]$/),
      hintsLeft: 2,
    });
    // The count reached every tab, and came before the hint.
    const counted = (m: Message) =>
      m.type === 'game_state' && (m.game as { hintsUsed: number }).hintsUsed === 1;
    const state = await client.waitFor(counted);
    expect(client.received.indexOf(state)).toBeLessThan(client.received.indexOf(hint));
    expect(state.game).toMatchObject({ hintsUsed: 1, hintsLeft: 2, assisted: true });
    await otherTab.waitFor(counted);
    expect(otherTab.received.some((m) => m.type === 'hint')).toBe(false);

    // The hint is a legal move: play it, the game goes on.
    client.send({ type: 'move', from: hint.from, to: hint.to });
    await client.waitFor(stateWith((game) => game.moves.length === 2));
  });

  it('a public bot game (#201): a spectator sees the bot move and the hint count, never the hint', async () => {
    const alice = await createTestPlayer();
    const { gameId } = gameManager.createBotGame(alice, 'white', level1(), null, null, 'public');
    const client = await connect(gameId, alice.cookie);
    await client.waitFor((m) => m.type === 'game_state');
    const carol = await createTestPlayer();
    const spectator = await connect(gameId, carol.cookie);
    expect(await spectator.waitFor((m) => m.type === 'game_state')).toMatchObject({
      role: 'spectator',
      yourColor: null,
    });

    client.send({ type: 'request_hint' });
    const hint = await client.waitFor((m) => m.type === 'hint');
    await spectator.waitFor(
      (m) => m.type === 'game_state' && (m.game as { hintsUsed: number }).hintsUsed === 1,
    );
    client.send({ type: 'move', from: hint.from, to: hint.to });
    await spectator.waitFor(stateWith((game) => game.moves.length === 2)); // the bot answered

    expect(spectator.received.some((m) => m.type === 'hint')).toBe(false);
  });

  it('3 hints, then HINT_LIMIT_REACHED', async () => {
    const { client } = await botGame();
    const hintsLeft: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      const mark = client.received.length;
      client.send({ type: 'request_hint' });
      const hint = await client.waitFor(
        (m) => client.received.indexOf(m) >= mark && m.type === 'hint',
      );
      hintsLeft.push(hint.hintsLeft);
    }
    expect(hintsLeft).toEqual([2, 1, 0]);

    client.send({ type: 'request_hint' });
    expect(await client.waitFor(isError('HINT_LIMIT_REACHED'))).toMatchObject({
      message: 'You have used all 3 hints in this game',
    });
  });

  it("on the bot's move: HINT_NOT_AVAILABLE, not retryable", async () => {
    setEngine(new FakeEngine({ delayMs: 1_000 })); // the bot thinks a while
    const { client } = await botGame();
    client.send({ type: 'move', from: 'e2', to: 'e4' });
    await client.waitFor(stateWith((game) => game.turn === 'black'));

    client.send({ type: 'request_hint' });

    expect(await client.waitFor(isError('HINT_NOT_AVAILABLE'))).toMatchObject({
      details: { retryable: false },
    });
  });

  it('in a game between people: NOT_A_BOT_GAME', async () => {
    const alice = await createTestPlayer();
    const bob = await createTestPlayer();
    const game = gameManager.createGame(alice, 'white');
    gameManager.joinAsPlayer(game.gameId, bob);
    const client = await connect(game.gameId, alice.cookie);
    const first = await client.waitFor((m) => m.type === 'game_state');
    expect(first.game).toMatchObject({ hintsUsed: 0, hintsLeft: null });

    client.send({ type: 'request_hint' });

    expect(await client.waitFor(isError('NOT_A_BOT_GAME'))).toBeDefined();
  });

  it('a takeback while the hint is searching: the hint is dropped and not counted', async () => {
    const { client } = await botGame();
    client.send({ type: 'move', from: 'a2', to: 'a3' });
    await client.waitFor(stateWith((game) => game.moves.length === 2));
    setEngine(new FakeEngine({ delayMs: 2_000 })); // the hint takes a while

    client.send({ type: 'request_hint' });
    await new Promise((resolve) => setTimeout(resolve, 50)); // searching now
    client.send({ type: 'takeback' });

    expect(await client.waitFor(isError('HINT_NOT_AVAILABLE'))).toMatchObject({
      details: { retryable: true },
    });
    const takenBack = await client.waitFor(
      (m) => m.type === 'game_state' && (m.game as { takebacks: number }).takebacks === 1,
    );
    expect(takenBack.game).toMatchObject({ hintsUsed: 0, hintsLeft: 3 });
    expect(client.received.some((m) => m.type === 'hint')).toBe(false);
  });

  it('a full engine queue: HINT_NOT_AVAILABLE (retryable), and no hint is used', async () => {
    const { client } = await botGame();
    const busy: Engine = {
      ...new FakeEngine(),
      bestMove: () => Promise.reject(new EngineBusyError()),
      evaluate: () => Promise.reject(new EngineBusyError()),
      status: () => ({ state: 'ready', kind: 'fake', size: 1, busy: 1, queued: 0 }) as never,
      warmUp: () => Promise.resolve({ name: 'busy' }),
      stop: () => Promise.resolve(),
    };
    setEngine(busy);

    client.send({ type: 'request_hint' });

    expect(await client.waitFor(isError('HINT_NOT_AVAILABLE'))).toMatchObject({
      details: { retryable: true },
    });
    // A later state still says 3 left: send a move to get one.
    setEngine(new FakeEngine());
    client.send({ type: 'move', from: 'e2', to: 'e4' });
    const next = await client.waitFor(stateWith((game) => game.moves.length >= 1));
    expect(next.game).toMatchObject({ hintsUsed: 0, hintsLeft: 3, assisted: false });
  });
});
