/**
 * Spectators (GitHub issue #201): anyone signed in may watch a **public** game live over the same
 * WebSocket as its players, with role 'spectator'. A private game closes them with 4403. One
 * connection per user per game (#220): opening it again takes over. A spectator never takes the
 * empty seat (#243: watching is its own path).
 *
 * MAX_SPECTATORS_PER_GAME is 3 in the tests (tests/setup-env.ts).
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
import { WebSocket } from 'ws';
import { createApp } from '../../../src/app.js';
import { ConflictError } from '../../../src/lib/errors/index.js';
import { setLogListener, type LogDetails } from '../../../src/lib/logger/index.js';
import { resolveBotStrength } from '../../../src/engine/index.js';
import { gameManager } from '../../../src/services/game-manager.js';
import { takeSeat } from '../../support/join.js';
import { CLOSE_CODES } from '../../../src/websocket/protocol.js';
import {
  attachWebSocketServer,
  type WebSocketServerHandle,
} from '../../../src/websocket/ws-server.js';
import { clearUsers } from '../../support/memory-repositories.js';
import { createTestPlayer, type TestPlayer } from '../../support/players.js';
import { request, TEST_ORIGIN } from '../../support/request.js';

type Message = Record<string, unknown> & { type: string };
interface GameView {
  status: string;
  moves: { san: string }[];
  spectators: number;
  visibility: string;
}

/** A WebSocket server and its port; `options` as in attachWebSocketServer. */
async function startServer(options: Parameters<typeof attachWebSocketServer>[1]) {
  const server = createServer(createApp());
  const wsServer = attachWebSocketServer(server, options);
  server.listen(0);
  await once(server, 'listening');
  return { server, wsServer, url: `ws://localhost:${(server.address() as AddressInfo).port}` };
}

let server: Server;
let wsServer: WebSocketServerHandle;
let baseUrl: string;
const sockets: WebSocket[] = [];

beforeAll(async () => {
  ({ server, wsServer, url: baseUrl } = await startServer({}));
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
  setLogListener(undefined);
});

/** Connect and keep every message; `waitFor` resolves with the first one that matches. */
async function connect(gameId: string, player: TestPlayer, url = baseUrl) {
  const ws = new WebSocket(`${url}/ws/games/${gameId}`, {
    origin: TEST_ORIGIN,
    headers: { Cookie: player.cookie },
  });
  sockets.push(ws);
  const received: Message[] = [];
  const waiters: { match: (m: Message) => boolean; resolve: (m: Message) => void }[] = [];
  let isClosed = false;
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
    ws.on('close', (code, reason) => {
      isClosed = true;
      resolve({ code, reason: reason.toString() });
    }),
  );
  await once(ws, 'open');
  return {
    received,
    closed,
    isClosed: () => isClosed,
    send: (message: unknown) => ws.send(JSON.stringify(message)),
    close: () => ws.close(),
    waitFor(match: (m: Message) => boolean): Promise<Message> {
      const found = received.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve) => waiters.push({ match, resolve }));
    },
  };
}
type Client = Awaited<ReturnType<typeof connect>>;

const isState = (m: Message) => m.type === 'game_state';
const stateWith = (check: (game: GameView) => boolean) => (m: Message) =>
  m.type === 'game_state' && check(m.game as GameView);
/** How many watch the game now, read from the game itself (game.spectators, #220); 0 once it is gone. */
const spectatorsOf = (gameId: string) => gameManager.findGame(gameId)?.spectators.size ?? 0;
const isCount = (count: number) => (m: Message) => m.type === 'spectators' && m.count === count;

async function createGame(
  player: TestPlayer,
  body: { color?: 'white' | 'black'; visibility?: 'public' | 'private' },
): Promise<string> {
  const res = await request(server).post('/games').set('Cookie', player.cookie).send(body);
  expect(res.status).toBe(201);
  return res.body.gameId as string;
}

/** Seat a player who isn't connected to this game (setup; 'join' itself is tested below, #222). */
function join(player: TestPlayer, gameId: string): void {
  takeSeat(gameId, player);
}

const isOffer = (m: Message) => m.type === 'seat_available' || m.type === 'seat_taken';

/** A public (or private) game being played: Alice White, Bob Black, both connected. */
async function playedGame(visibility: 'public' | 'private' = 'public') {
  const [alice, bob] = [await createTestPlayer(), await createTestPlayer()];
  const gameId = await createGame(alice, { color: 'white', visibility });
  join(bob, gameId);
  const white = await connect(gameId, alice);
  const black = await connect(gameId, bob);
  await white.waitFor(isState);
  await black.waitFor(isState);
  return { gameId, alice, bob, white, black };
}

/**
 * Connect, answer the offer with 'watch' (#222), and wait for the first state. Someone already
 * watching (another tab) gets no offer: their new connection takes the watching over (#220).
 */
async function watch(gameId: string, player?: TestPlayer): Promise<Client> {
  const client = await connect(gameId, player ?? (await createTestPlayer()));
  const first = await client.waitFor((m) => isOffer(m) || isState(m));
  if (isOffer(first)) client.send({ type: 'watch' });
  await client.waitFor(isState);
  return client;
}

describe('who may watch', () => {
  it('a private game being played → closed with 4403 "This game is private"; nothing sent', async () => {
    const { gameId } = await playedGame('private');
    const client = await connect(gameId, await createTestPlayer());

    expect(await client.closed).toEqual({
      code: CLOSE_CODES.GAME_PRIVATE,
      reason: 'This game is private',
    });
    expect(client.received.filter((m) => m.type !== 'authenticated')).toEqual([]);
  });

  it('a private game waiting: offered the seat only (#222); watching it → error GAME_PRIVATE', async () => {
    const gameId = await createGame(await createTestPlayer(), { visibility: 'private' });
    const client = await connect(gameId, await createTestPlayer());

    expect(await client.waitFor(isOffer)).toEqual({ type: 'seat_available', canWatch: false });
    client.send({ type: 'watch' });

    expect(await client.waitFor((m) => m.type === 'error')).toMatchObject({
      code: 'GAME_PRIVATE',
    });
    expect(client.isClosed()).toBe(false);
    expect(client.received.filter(isState)).toEqual([]);
  });

  it('no such game → 4404, as before', async () => {
    const client = await connect('ABCDEFGH', await createTestPlayer());
    expect((await client.closed).code).toBe(CLOSE_CODES.GAME_NOT_FOUND);
  });

  it('a public game being played → role spectator, no colour, the whole game, counted', async () => {
    const { gameId, alice, bob } = await playedGame();
    const carol = await createTestPlayer();

    const client = await connect(gameId, carol);

    expect(await client.waitFor((m) => m.type === 'authenticated')).toEqual({
      type: 'authenticated',
      player: { name: carol.name },
    });
    // Offered to watch (#222): nothing of the game, and not counted, until they say yes.
    expect(await client.waitFor(isOffer)).toEqual({ type: 'seat_taken' });
    expect(spectatorsOf(gameId)).toBe(0);
    client.send({ type: 'watch' });
    const state = await client.waitFor(isState);
    expect(state).toMatchObject({
      type: 'game_state',
      role: 'spectator',
      yourColor: null,
      game: {
        status: 'active',
        visibility: 'public',
        spectators: 1,
        white: { name: alice.name },
        black: { name: bob.name },
      },
    });
    // A spectator has no opponent: no opponent_presence, but both players' presence (#220).
    expect(client.received.some((m) => m.type === 'opponent_presence')).toBe(false);
    expect(await client.waitFor((m) => m.type === 'presence')).toEqual({
      type: 'presence',
      white: true,
      black: true,
    });
    expect(spectatorsOf(gameId)).toBe(1);
  });
});

describe('what spectators and players get', () => {
  it('players hear the count, never a presence change; the spectator gets every move', async () => {
    const { gameId, white, black } = await playedGame();
    const presenceBefore = black.received.filter((m) => m.type === 'opponent_presence').length;

    const spectator = await watch(gameId);
    await white.waitFor(isCount(1));
    await black.waitFor(isCount(1));
    expect(black.received.filter((m) => m.type === 'opponent_presence')).toHaveLength(
      presenceBefore,
    );

    white.send({ type: 'move', from: 'e2', to: 'e4' });
    const moved = await spectator.waitFor(stateWith((game) => game.moves.length === 1));
    expect(moved).toMatchObject({ role: 'spectator', yourColor: null });
    expect((moved.game as GameView).moves[0]!.san).toBe('e4');
  });

  it("a spectator's actions → NOT_A_PLAYER, the game is unchanged, and the connection stays open", async () => {
    const { gameId, white } = await playedGame();
    const spectator = await watch(gameId);

    for (const message of [
      { type: 'move', from: 'e2', to: 'e4' },
      { type: 'resign' },
      { type: 'offer_draw' },
      { type: 'takeback' },
      { type: 'request_hint' },
    ]) {
      spectator.send(message);
    }

    const errors = () =>
      spectator.received.filter((m) => m.type === 'error' && m.code === 'NOT_A_PLAYER');
    await spectator.waitFor(() => errors().length === 5);
    expect(errors()).toHaveLength(5);
    expect(spectator.isClosed()).toBe(false);
    // The game is as it was: White plays the first move herself.
    white.send({ type: 'move', from: 'd2', to: 'd4' });
    const moved = await spectator.waitFor(stateWith((game) => game.moves.length === 1));
    expect((moved.game as GameView).moves[0]!.san).toBe('d4');
  });

  it('opening the game again takes over (4410): still one spectator; the count drops as they leave', async () => {
    const { gameId, white } = await playedGame();
    const carol = await createTestPlayer();

    const tab1 = await watch(gameId, carol);
    const tab2 = await watch(gameId, carol);
    expect(await tab1.closed).toEqual({
      code: CLOSE_CODES.GAME_OPENED_ELSEWHERE,
      reason: 'Game opened on another device',
    });
    expect(spectatorsOf(gameId)).toBe(1); // Carol still watches, in tab 2
    const dave = await watch(gameId);
    await white.waitFor(isCount(2));
    // The takeover sent no count: 1 (Carol), then 2 (Dave).
    expect(white.received.filter((m) => m.type === 'spectators').map((m) => m.count)).toEqual([
      1, 2,
    ]);

    tab2.close();
    await white.waitFor(isCount(1));
    dave.close();
    await white.waitFor(isCount(0));
    expect(spectatorsOf(gameId)).toBe(0);
  });

  it("spectators hear when a player leaves and comes back ('presence', #220)", async () => {
    const { gameId, bob, black } = await playedGame();
    const spectator = await watch(gameId);
    await spectator.waitFor((m) => m.type === 'presence');

    black.close();
    await spectator.waitFor((m) => m.type === 'presence' && m.black === false);
    await connect(gameId, bob);
    await spectator.waitFor((m) => m.type === 'presence' && m.black === true);
  });

  it('a spectator leaving sets no deadline: the players see no one away', async () => {
    const { gameId, white } = await playedGame();
    const spectator = await watch(gameId);
    spectator.close();
    await white.waitFor(isCount(0));

    white.send({ type: 'move', from: 'e2', to: 'e4' });
    const state = await white.waitFor(stateWith((game) => game.moves.length === 1));
    expect(state.game).toMatchObject({ disconnectMsLeft: { white: null, black: null } });
  });
});

describe('the limit (MAX_SPECTATORS_PER_GAME, 3 in tests)', () => {
  it('the 4th person to watch → closed with 4430; a watcher opening it again still connects (takeover)', async () => {
    const { gameId } = await playedGame();
    const watchers = [await createTestPlayer(), await createTestPlayer(), await createTestPlayer()];
    for (const watcher of watchers) await watch(gameId, watcher);
    const logs: LogDetails[] = [];
    setLogListener((entry) => logs.push(entry.details));

    const fourth = await connect(gameId, await createTestPlayer());
    await fourth.waitFor(isOffer); // offered; refused when they answer (#222)
    fourth.send({ type: 'watch' });
    expect(await fourth.closed).toEqual({
      code: CLOSE_CODES.SPECTATORS_FULL,
      reason: 'Too many spectators',
    });
    expect(logs).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        message: 'spectator refused: too many spectators',
        context: expect.objectContaining({ gameId }),
        data: expect.objectContaining({ limit: 3 }),
      }),
    );

    const secondTab = await watch(gameId, watchers[0]);
    expect(secondTab.isClosed()).toBe(false);
    expect(spectatorsOf(gameId)).toBe(3);
  });

  it('the players are never refused: a full public game still takes their connections', async () => {
    const { gameId, alice } = await playedGame();
    for (let i = 0; i < 3; i++) await watch(gameId);

    const aliceAgain = await connect(gameId, alice);
    expect(await aliceAgain.waitFor(isState)).toMatchObject({ role: 'player', yourColor: 'white' });
  });
});

describe('watching a waiting public game (#243: spectators never take the seat)', () => {
  it('a spectator who sends join gets NOT_A_PLAYER and keeps watching; the seat stays empty', async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, { color: 'black', visibility: 'public' });
    const creator = await connect(gameId, alice);
    await creator.waitFor(isState);
    const carol = await createTestPlayer();
    const client = await watch(gameId, carol);
    expect(client.received.find(isState)).toMatchObject({
      role: 'spectator',
      game: { status: 'waiting' },
    });

    client.send({ type: 'join' });

    expect(await client.waitFor((m) => m.type === 'error')).toMatchObject({
      code: 'NOT_A_PLAYER',
      message: 'You are watching this game: spectators can’t take the seat',
    });
    expect(client.isClosed()).toBe(false);
    expect(gameManager.findGame(gameId)).toMatchObject({ status: 'waiting', white: null });
  });

  // #247: the server can't tell a link visitor from the Spectate list's, so it offers both the
  // seat and watching; the app offers a link visitor only the seat ("Join this game?").
  it('one offer for every visitor (canWatch: true); join seats them, watch makes a spectator', async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, { color: 'black', visibility: 'public' });
    const creator = await connect(gameId, alice);
    await creator.waitFor(isState);
    const [fromList, fromLink] = [await createTestPlayer(), await createTestPlayer()];

    const listClient = await connect(gameId, fromList);
    const linkClient = await connect(gameId, fromLink);
    expect(await listClient.waitFor(isOffer)).toEqual({ type: 'seat_available', canWatch: true });
    expect(await linkClient.waitFor(isOffer)).toEqual({ type: 'seat_available', canWatch: true });
    listClient.send({ type: 'watch' });
    await listClient.waitFor(isState);
    linkClient.send({ type: 'join' });

    expect(await linkClient.waitFor(stateWith((game) => game.status === 'active'))).toMatchObject({
      role: 'player',
      yourColor: 'white',
    });
    expect(await listClient.waitFor(stateWith((game) => game.status === 'active'))).toMatchObject({
      role: 'spectator',
      yourColor: null,
    });
  });

  it('someone else joins by the link: the game starts and the spectator watches it', async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, { color: 'black', visibility: 'public' });
    const creator = await connect(gameId, alice);
    await creator.waitFor(isState);
    const spectator = await watch(gameId);
    const bob = await createTestPlayer();

    const joiner = await connect(gameId, bob);
    await joiner.waitFor(isOffer);
    joiner.send({ type: 'join' });

    const started = await spectator.waitFor(stateWith((game) => game.status === 'active'));
    expect(started).toMatchObject({ role: 'spectator', yourColor: null });
    joiner.send({ type: 'move', from: 'e2', to: 'e4' });
    await spectator.waitFor(stateWith((game) => game.moves.length === 1));
  });

  it('the creator cancels the waiting game → spectators are closed with 4000', async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, { visibility: 'public' });
    const spectator = await watch(gameId);

    await request(server).delete(`/games/${gameId}`).set('Cookie', alice.cookie).expect(204);

    expect(await spectator.closed).toEqual({ code: CLOSE_CODES.GAME_ENDED, reason: 'Game ended' });
    expect(spectatorsOf(gameId)).toBe(0);
  });
});

describe('the end of a public game', () => {
  it('spectators get the result, then 4000, like the players; no save status (#221)', async () => {
    const { gameId, white } = await playedGame();
    const spectator = await watch(gameId);

    white.send({ type: 'resign' });

    const final = await spectator.waitFor(stateWith((game) => game.status === 'finished'));
    expect(final).toMatchObject({ role: 'spectator', game: { result: { winner: 'black' } } });
    expect((await spectator.closed).code).toBe(CLOSE_CODES.GAME_ENDED);
    expect(spectator.received.at(-1)).toBe(final);
  });
});

describe('every change is sent at once (#220: no pacing)', () => {
  it('a crowd arriving: one count per arrival, to the players and the spectators', async () => {
    const { gameId, white } = await playedGame();

    const first = await watch(gameId);
    for (let i = 0; i < 2; i++) await watch(gameId);
    await white.waitFor(isCount(3));
    await first.waitFor(isCount(3));

    const counts = white.received.filter((m) => m.type === 'spectators').map((m) => m.count);
    expect(counts).toEqual([1, 2, 3]);
  });
});

describe('one game per player (#175): no watching while you have a game', () => {
  it('someone with a waiting game → closed with 4431 "You are playing another game"; not counted', async () => {
    const { gameId } = await playedGame();
    const carol = await createTestPlayer();
    await createGame(carol, {});

    const client = await connect(gameId, carol);

    expect(await client.closed).toEqual({
      code: CLOSE_CODES.PLAYING_ANOTHER_GAME,
      reason: 'You are playing another game',
    });
    expect(client.received.some(isState)).toBe(false);
    expect(spectatorsOf(gameId)).toBe(0);
  });

  it('someone playing a game → 4431 at a waiting public game too', async () => {
    const { alice } = await playedGame();
    const waiting = await createGame(await createTestPlayer(), { visibility: 'public' });

    const client = await connect(waiting, alice);

    expect((await client.closed).code).toBe(CLOSE_CODES.PLAYING_ANOTHER_GAME);
  });

  it('a spectator who creates a game → their watching ends with 4431; the players see the count drop', async () => {
    const { gameId, white } = await playedGame();
    const carol = await createTestPlayer();
    const watching = await watch(gameId, carol);
    await white.waitFor(isCount(1));

    await createGame(carol, {});

    expect(await watching.closed).toEqual({
      code: CLOSE_CODES.PLAYING_ANOTHER_GAME,
      reason: 'You are playing another game',
    });
    await white.waitFor(isCount(0));
    expect(spectatorsOf(gameId)).toBe(0);
  });

  it('a spectator who joins another game → their watching ends with 4431', async () => {
    const { gameId } = await playedGame();
    const carol = await createTestPlayer();
    const watching = await watch(gameId, carol);
    const other = await createGame(await createTestPlayer(), {});

    join(carol, other);

    expect((await watching.closed).code).toBe(CLOSE_CODES.PLAYING_ANOTHER_GAME);
  });

  it('a spectator who starts a game against the computer → their watching ends with 4431', async () => {
    const { gameId } = await playedGame();
    const carol = await createTestPlayer();
    const watching = await watch(gameId, carol);

    // Through the service, as in ws-bot.test.ts: the test server has no engine for POST /games/bot.
    const strength = resolveBotStrength(
      { level: 1 },
      { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 },
    );
    gameManager.createBotGame(
      { playerId: carol.playerId, name: carol.name },
      'white',
      strength,
      null,
    );

    expect((await watching.closed).code).toBe(CLOSE_CODES.PLAYING_ANOTHER_GAME);
  });

  it('someone whose game is over may watch again', async () => {
    const { gameId } = await playedGame();
    const carol = await createTestPlayer();
    const own = await createGame(carol, {});
    await request(server).delete(`/games/${own}`).set('Cookie', carol.cookie).expect(204);

    const client = await watch(gameId, carol);

    expect(client.isClosed()).toBe(false);
    expect(spectatorsOf(gameId)).toBe(1);
  });
});

describe('answers to the offer that come too late, or from a player (#222)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** The refusal a game of their own gives (#175), as if it began while the answer was on its way. */
  const playingElsewhere = () =>
    new ConflictError('You already have a game: finish or cancel it first', {
      code: 'GAME_IN_PROGRESS',
      details: { gameId: 'ZZZZ2345', status: 'waiting' },
    });

  it("a player's 'watch' → error ALREADY_A_PLAYER; still the player, connection open", async () => {
    const { gameId, white, black } = await playedGame();

    white.send({ type: 'watch' });

    expect(await white.waitFor((m) => m.type === 'error')).toMatchObject({
      code: 'ALREADY_A_PLAYER',
    });
    expect(white.isClosed()).toBe(false);
    expect(spectatorsOf(gameId)).toBe(0);
    // Still White: the move is played.
    white.send({ type: 'move', from: 'e2', to: 'e4' });
    await black.waitFor(stateWith((game) => game.moves.length === 1));
  });

  it("'join' from a visitor whose own game began meanwhile (another tab) → closed with 4431; the seat stays empty", async () => {
    const alice = await createTestPlayer();
    const gameId = await createGame(alice, { visibility: 'private' });
    const visitor = await connect(gameId, await createTestPlayer());
    await visitor.waitFor(isOffer);
    jest.spyOn(gameManager, 'joinAsPlayer').mockImplementationOnce(() => {
      throw playingElsewhere();
    });

    visitor.send({ type: 'join' });

    expect(await visitor.closed).toEqual({
      code: CLOSE_CODES.PLAYING_ANOTHER_GAME,
      reason: 'You are playing another game',
    });
    expect(gameManager.findGame(gameId)).toMatchObject({ status: 'waiting' });
  });

  it("'watch' from a visitor whose own game began meanwhile → closed with 4431; not counted", async () => {
    const { gameId, white } = await playedGame();
    const visitor = await connect(gameId, await createTestPlayer());
    await visitor.waitFor(isOffer);
    jest.spyOn(gameManager, 'requireWatchable').mockImplementationOnce(() => {
      throw playingElsewhere();
    });

    visitor.send({ type: 'watch' });

    expect((await visitor.closed).code).toBe(CLOSE_CODES.PLAYING_ANOTHER_GAME);
    expect(visitor.received.filter(isState)).toEqual([]);
    expect(spectatorsOf(gameId)).toBe(0);
    expect(white.received.some(isCount(1))).toBe(false);
  });
});

describe('deleting the account needs WebSocket clearance (GitHub issue #216)', () => {
  it('while watching: 409 CONNECTED_TO_GAME, nothing deleted, the watching goes on', async () => {
    const { gameId, white } = await playedGame();
    const carol = await createTestPlayer();
    const watching = await watch(gameId, carol);
    await white.waitFor(isCount(1));

    const refused = await request(server)
      .post('/api/auth/delete-user')
      .set('Cookie', carol.cookie)
      .send({});

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'CONNECTED_TO_GAME',
      details: { gameId, role: 'spectator' },
    });
    expect(watching.isClosed()).toBe(false);
    await request(server).get('/me').set('Cookie', carol.cookie).expect(200);
  });

  it('after leaving the game page, the same request deletes the account; its cookie can no longer connect (4401)', async () => {
    const { gameId, white } = await playedGame();
    const carol = await createTestPlayer();
    const watching = await watch(gameId, carol);
    await white.waitFor(isCount(1));
    watching.close();
    await white.waitFor(isCount(0));

    await request(server)
      .post('/api/auth/delete-user')
      .set('Cookie', carol.cookie)
      .send({})
      .expect(200);

    const client = await connect(gameId, carol);
    expect((await client.closed).code).toBe(CLOSE_CODES.AUTH_FAILED);
  });
});
