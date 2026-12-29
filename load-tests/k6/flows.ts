/**
 * What the load-test players do (GitHub issue #257): play a game between two accounts, play the
 * computer, watch a public game, press Play, sign in. Each scenario in load-tests/scenarios/
 * runs some of these. Moves are random legal moves (chess.js), so games look like real traffic:
 * one message per move, a game_state back to everyone in the game.
 *
 * Every step is counted in failed_actions (tag `action`). A failed iteration is logged and
 * the virtual user carries on with the next one: a run stops only on a failed threshold.
 */
import exec from 'k6/execution';
import { Chess } from '../../node_modules/chess.js/dist/esm/chess.js';
import { accountName, accountsOfUser } from '../lib/accounts.ts';
import {
  newMoves,
  pickMove,
  seededRandom,
  thinkMs,
  type Random,
  type ServerMove,
} from '../lib/moves.ts';
import { ACCOUNT_COUNT, PASSWORD, PREFIX, SEED, TIMEOUTS, type Pace } from './config.ts';
import { currentGame, errorCode, forgetSession, request, sessionOf } from './api.ts';
import {
  botAnswer,
  failedActions,
  gamesPlayed,
  moveDelivered,
  moveRoundTrip,
  pairTime,
  reconnectTime,
  refused,
  signInTime,
  spectatorUpdates,
} from './metrics.ts';
import {
  GAME_OVER_CODES,
  GameSocket,
  SocketClosed,
  WaitTimedOut,
  pause,
  type Message,
} from './socket.ts';

// ── Shared ─────────────────────────────────────────────────────────────────────

let randomOfUser: Random | undefined;

/** This virtual user's random numbers: from SEED and its number, so a run can be repeated. */
export function random(): number {
  randomOfUser ??= seededRandom(SEED + exec.vu.idInTest * 7919);
  return randomOfUser();
}

/** This virtual user's two accounts (lib/accounts.ts). */
export function myAccounts(): [number, number] {
  return accountsOfUser(exec.vu.idInTest);
}

/** Run one step, counting it in failed_actions. */
async function step<T>(action: string, run: () => Promise<T> | T): Promise<T> {
  try {
    const result = await run();
    failedActions.add(false, { action });
    return result;
  } catch (error) {
    failedActions.add(true, { action });
    throw error;
  }
}

/**
 * One iteration of a scenario: a failure is logged (with the scenario's name) and followed by a
 * short pause, so a broken server isn't hammered by retries.
 */
export async function iteration(name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    console.warn(`[${name}] vu ${exec.vu.idInTest}: ${(error as Error).message}`);
    if (error instanceof SocketClosed && error.code === 4401) {
      for (const account of myAccounts()) forgetSession(account);
    }
    await pause(2000);
  }
}

/** A local copy of the position, to choose legal moves. */
class Board {
  private readonly chess = new Chess();

  sync(played: ServerMove[]): void {
    for (const move of newMoves(played, this.chess.history().length)) {
      this.chess.move({ from: move.from, to: move.to, promotion: move.promotion });
    }
  }

  pick() {
    return pickMove(this.chess.moves({ verbose: true }), random);
  }
}

/** Has the game in `game` moved past `count` moves, or ended? */
const movedPast = (count: number) => (game: { moves: unknown[]; status: string }) =>
  game.moves.length > count || game.status === 'finished';

/** The mover's answer to a move: its new game_state, or an error (refused move). */
function ownAnswer(socket: GameSocket, count: number): Promise<Message> {
  return socket
    .waitFor(
      (message) =>
        (message.type === 'game_state' && movedPast(count)(message.game)) ||
        message.type === 'error',
      TIMEOUTS.move,
      'the game_state after a move',
    )
    .then((message) => {
      if (message.type === 'error') throw new Error(`move refused: ${message.code}`);
      return message;
    });
}

/**
 * A game the account may have left behind (a run stopped mid-game, a step that failed): a
 * waiting one is cancelled, one being played is resigned. One game per account (#175) would
 * otherwise refuse the next with 409 GAME_IN_PROGRESS.
 */
export async function clearLeftover(account: number): Promise<void> {
  let cookie = sessionOf(account);
  let game: { gameId: string; status: string } | null;
  try {
    game = currentGame(cookie);
  } catch {
    forgetSession(account); // signed in elsewhere meanwhile: sign in again once
    cookie = sessionOf(account);
    game = currentGame(cookie);
  }
  if (!game) return;
  if (game.status === 'waiting') {
    request('DELETE', `/games/${game.gameId}`, cookie);
    return;
  }
  let socket: GameSocket | undefined;
  try {
    socket = await GameSocket.open(game.gameId, cookie);
    await socket.waitForGame(() => true, TIMEOUTS.move, 'the leftover game');
    socket.send({ type: 'resign' });
    await socket.closedByServer();
  } catch (error) {
    if (!(error instanceof SocketClosed && GAME_OVER_CODES.includes(error.code))) throw error;
  } finally {
    await socket?.close();
  }
}

// ── A: a game between two people ──────────────────────────────────────────────

export class HumanGame {
  readonly gameId: string;
  private white: GameSocket;
  private black: GameSocket;
  private readonly cookies: { white: string; black: string };
  private readonly board = new Board();

  private constructor(
    gameId: string,
    white: GameSocket,
    black: GameSocket,
    cookies: { white: string; black: string },
  ) {
    this.gameId = gameId;
    this.white = white;
    this.black = black;
    this.cookies = cookies;
  }

  /**
   * `whiteAccount` creates a game and `blackAccount` takes its seat ('join'), as with a link.
   * Undefined when the server is full (503: counted in `refused`).
   */
  static async start(
    whiteAccount: number,
    blackAccount: number,
    visibility: 'private' | 'public',
  ): Promise<HumanGame | undefined> {
    await clearLeftover(whiteAccount);
    await clearLeftover(blackAccount);
    const cookies = { white: sessionOf(whiteAccount), black: sessionOf(blackAccount) };
    const created = request('POST', '/games', cookies.white, { color: 'white', visibility });
    if (created.status === 503) {
      refused.add(1, { reason: errorCode(created) });
      return undefined;
    }
    const gameId = await step('create_game', () => {
      if (created.status !== 201)
        throw new Error(`POST /games: ${created.status} ${errorCode(created)}`);
      return String(created.json('gameId'));
    });
    return step('join_game', async () => {
      const white = await GameSocket.open(gameId, cookies.white);
      const black = await GameSocket.open(gameId, cookies.black);
      await black.waitFor(
        (message) => message.type === 'seat_available',
        TIMEOUTS.move,
        'seat_available',
      );
      black.send({ type: 'join' });
      const started = (game: { status: string }) => game.status === 'active';
      await Promise.all([
        white.waitForGame(started, TIMEOUTS.move, 'the started game'),
        black.waitForGame(started, TIMEOUTS.move, 'the started game'),
      ]);
      return new HumanGame(gameId, white, black, cookies);
    });
  }

  get active(): boolean {
    return this.white.game?.status === 'active';
  }

  /** Play `plies` moves (both sides), each after a pause; stops early if the game ends. */
  async play(plies: number, pace: Pace): Promise<void> {
    for (let ply = 0; ply < plies && this.active; ply++) {
      await pause(thinkMs(pace.thinkMinMs, pace.thinkMaxMs, random));
      await step('move', () => this.playMove());
    }
  }

  private async playMove(): Promise<void> {
    const game = this.white.game!;
    this.board.sync(game.moves);
    const move = this.board.pick();
    if (!move) return;
    const [mover, other] =
      game.turn === 'white' ? [this.white, this.black] : [this.black, this.white];
    const count = game.moves.length;
    mover.forget('error');
    const sent = Date.now();
    mover.send({ type: 'move', ...move });
    await Promise.all([
      ownAnswer(mover, count).then(() => moveRoundTrip.add(Date.now() - sent)),
      other
        .waitForGame(movedPast(count), TIMEOUTS.move, "the opponent's game_state")
        .then(() => moveDelivered.add(Date.now() - sent)),
    ]);
  }

  /**
   * Both players' connections close and open again at once (the reconnect storm, scenario F).
   * reconnect_time: a new connection opened → its game_state.
   */
  async reconnect(): Promise<void> {
    await Promise.all([this.white.close(), this.black.close()]);
    const reopen = async (cookie: string) => {
      const started = Date.now();
      const socket = await GameSocket.open(this.gameId, cookie);
      await socket.waitForGame(() => true, TIMEOUTS.move, 'the game_state after a reconnect');
      reconnectTime.add(Date.now() - started);
      return socket;
    };
    [this.white, this.black] = await step('reconnect', () =>
      Promise.all([reopen(this.cookies.white), reopen(this.cookies.black)]),
    );
  }

  /** Resign if the game is still on (the side to move), then wait for both connections to close. */
  async finish(): Promise<void> {
    try {
      if (this.active) {
        const mover = this.white.game!.turn === 'white' ? this.white : this.black;
        mover.send({ type: 'resign' });
      }
      await step('game_end', async () => {
        const closes = await Promise.all([
          this.white.closedByServer(),
          this.black.closedByServer(),
        ]);
        if (closes.some((close) => !close || !GAME_OVER_CODES.includes(close.code))) {
          throw new Error(
            `game ${this.gameId} did not end cleanly: ${closes.map((c) => c?.code ?? 'open').join(', ')}`,
          );
        }
      });
      gamesPlayed.add(1, { kind: 'human' });
    } finally {
      await Promise.all([this.white.close(), this.black.close()]);
    }
  }

  /** Close both connections without waiting for the game (after a failure). */
  async abandon(): Promise<void> {
    await Promise.all([this.white.close(), this.black.close()]);
  }
}

/** Scenario A: one private game between this user's two accounts, played to `pace.plies`. */
export async function humanGame(
  pace: Pace,
  visibility: 'private' | 'public' = 'private',
): Promise<void> {
  const [white, black] = myAccounts();
  const game = await HumanGame.start(white, black, visibility);
  if (!game) return pause(5000);
  try {
    await game.play(pace.plies, pace);
    await game.finish();
  } catch (error) {
    await game.abandon();
    throw error;
  }
}

// ── B: a game against the computer ────────────────────────────────────────────

/** Scenario B: a private game against the computer at one of `levels`, `pace.plies` of our moves. */
export async function botGame(pace: Pace, levels: number[]): Promise<void> {
  const [account] = myAccounts();
  await clearLeftover(account);
  const cookie = sessionOf(account);
  const level = levels[Math.floor(random() * levels.length)]!;
  const created = request('POST', '/games/bot', cookie, {
    level,
    color: 'white',
    visibility: 'private',
  });
  if (created.status === 503) {
    refused.add(1, { reason: errorCode(created) });
    return pause(5000);
  }
  const gameId = await step('create_bot_game', () => {
    if (created.status !== 201)
      throw new Error(`POST /games/bot: ${created.status} ${errorCode(created)}`);
    return String(created.json('gameId'));
  });
  const socket = await step('open_bot_game', () => GameSocket.open(gameId, cookie));
  const board = new Board();
  const tags = { level: String(level) };
  try {
    await socket.waitForGame((game) => game.status === 'active', TIMEOUTS.move, 'the bot game');
    for (let ply = 0; ply < pace.plies; ply++) {
      const game = socket.game!;
      if (game.status !== 'active') break;
      await pause(thinkMs(pace.thinkMinMs, pace.thinkMaxMs, random));
      board.sync(game.moves);
      const move = board.pick();
      if (!move) break;
      const count = game.moves.length;
      socket.forget('error');
      const sent = Date.now();
      socket.send({ type: 'move', ...move });
      const own = await step('move', () => ownAnswer(socket, count));
      const confirmed = Date.now();
      moveRoundTrip.add(confirmed - sent, tags);
      if (own.game.status !== 'active') break;
      await step('bot_move', () =>
        socket.waitForGame(movedPast(count + 1), TIMEOUTS.bot, "the bot's move"),
      );
      botAnswer.add(Date.now() - confirmed, tags);
    }
    if (socket.game?.status === 'active') socket.send({ type: 'resign' });
    await step('game_end', async () => {
      const close = await socket.closedByServer();
      if (!close || !GAME_OVER_CODES.includes(close.code)) {
        throw new Error(`bot game ${gameId} did not end cleanly: ${close?.code ?? 'still open'}`);
      }
    });
    gamesPlayed.add(1, { kind: 'bot' });
  } finally {
    await socket.close();
  }
}

// ── C: spectators ─────────────────────────────────────────────────────────────

/** Scenario C, the host: a public game between its two accounts, played slowly to the end. */
export async function hostPublicGame(pace: Pace): Promise<void> {
  await humanGame(pace, 'public');
}

let spectatorReady = false;

/**
 * Scenario C, a spectator: watch the most-watched public game of a load-test account until it
 * ends. Waits up to a minute for one to appear.
 */
export async function spectate(): Promise<void> {
  const [account] = myAccounts();
  if (!spectatorReady) {
    await clearLeftover(account); // someone with a game of their own may not watch (#175)
    spectatorReady = true;
  }
  const cookie = sessionOf(account);
  const gameId = await step('find_public_game', async () => {
    for (let tries = 0; tries < 20; tries++) {
      const list = request(
        'GET',
        '/games/spectate?waiting=false',
        cookie,
        undefined,
        'GET /games/spectate',
      );
      if (list.status === 200) {
        const games = (list.json('games') ?? []) as {
          gameId: string;
          white: { name: string } | null;
        }[];
        const hosted = games.find((game) => game.white?.name.startsWith(PREFIX));
        if (hosted) return hosted.gameId;
      } else if (list.status === 429) {
        refused.add(1, { reason: 'spectate_list_rate_limited' });
      }
      await pause(3000);
    }
    throw new Error('no public load-test game to watch');
  });
  let socket: GameSocket | undefined;
  try {
    socket = await GameSocket.open(gameId, cookie);
    await socket.waitFor(
      (message) => message.type === 'seat_taken' || message.type === 'seat_available',
      TIMEOUTS.move,
      'the offer to watch',
    );
    socket.send({ type: 'watch' });
    await step('watch', () => socket!.waitForGame(() => true, TIMEOUTS.move, 'the watched game'));
    socket.onMessage = (message) => {
      if (message.type === 'game_state') spectatorUpdates.add(1);
    };
    const close = await socket.closedByServer(3 * 3600_000);
    if (close?.code === 4430) refused.add(1, { reason: 'SPECTATORS_FULL' });
  } catch (error) {
    if (error instanceof SocketClosed && error.code === 4430) {
      refused.add(1, { reason: 'SPECTATORS_FULL' });
      return pause(5000);
    }
    if (error instanceof SocketClosed && GAME_OVER_CODES.includes(error.code)) return;
    throw error;
  } finally {
    await socket?.close();
  }
}

// ── D: matchmaking ────────────────────────────────────────────────────────────

/** How long a Play search waits for an opponent here (the server's own limit is 5 minutes). */
const SEARCH_WAIT_MS = 60_000;

/**
 * Scenario D: press Play, wait for an opponent (pair_time), and end the game at once: White
 * resigns. Another virtual user is the opponent.
 */
export async function matchmake(): Promise<void> {
  const [account] = myAccounts();
  await clearLeftover(account);
  const cookie = sessionOf(account);
  const pressed = Date.now();
  const response = request('POST', '/games/play', cookie);
  if (response.status === 429 || response.status === 503) {
    refused.add(1, { reason: errorCode(response) });
    return pause(5000);
  }
  const gameId = await step('play', () => {
    if (response.status !== 201)
      throw new Error(`POST /games/play: ${response.status} ${errorCode(response)}`);
    return String(response.json('gameId'));
  });
  let socket: GameSocket | undefined;
  try {
    socket = await GameSocket.open(gameId, cookie);
    let started: Message;
    try {
      started = await socket.waitForGame(
        (game) => game.status !== 'waiting',
        SEARCH_WAIT_MS,
        'an opponent',
      );
    } catch (error) {
      if (!(error instanceof WaitTimedOut)) throw error;
      refused.add(1, { reason: 'no_opponent' });
      request('DELETE', `/games/${gameId}`, cookie);
      return;
    }
    pairTime.add(Date.now() - pressed);
    if (started.yourColor === 'white' && started.game.status === 'active')
      socket.send({ type: 'resign' });
    await step('game_end', async () => {
      const close = await socket!.closedByServer();
      if (!close || !GAME_OVER_CODES.includes(close.code)) {
        throw new Error(`matched game ${gameId} did not end: ${close?.code ?? 'still open'}`);
      }
    });
    gamesPlayed.add(1, { kind: 'play' });
  } catch (error) {
    // The opponent resigned before this connection opened: the game is already gone.
    if (error instanceof SocketClosed && GAME_OVER_CODES.includes(error.code)) return;
    throw error;
  } finally {
    await socket?.close();
  }
}

// ── E: sign-in burst ──────────────────────────────────────────────────────────

/**
 * Scenario E: one sign-in of a random load-test account. 200 is a success, 429 a clean refusal
 * by the limit per address (counted in `refused`), anything else a failure.
 */
export function signInOnce(): void {
  // Never the last account: the live dashboard's (#264).
  const account = 1 + Math.floor(random() * Math.max(1, ACCOUNT_COUNT - 1));
  const response = request(
    'POST',
    '/api/auth/sign-in/username',
    undefined,
    { username: accountName(PREFIX, account), password: PASSWORD },
    'sign_in',
  );
  signInTime.add(response.timings.duration);
  if (response.status === 429) {
    refused.add(1, { reason: 'sign_in_rate_limited' });
    return;
  }
  failedActions.add(response.status !== 200, { action: 'sign_in' });
  if (response.status !== 200) console.warn(`[sign-in] ${response.status} ${errorCode(response)}`);
}

// ── F: reconnect storm ────────────────────────────────────────────────────────

/**
 * Scenario F: start a game, play a few moves, then at `stormAt` (the same moment for every
 * virtual user) close both connections and open them again; play a few more moves and resign.
 */
export async function reconnectStorm(pace: Pace, stormAt: number): Promise<void> {
  const [white, black] = myAccounts();
  const game = await HumanGame.start(white, black, 'private');
  if (!game) return;
  try {
    await game.play(4, pace);
    const wait = stormAt - Date.now();
    if (wait < 0)
      console.warn(`[reconnect] vu ${exec.vu.idInTest} was ready ${-wait} ms after the storm`);
    await pause(Math.max(0, wait));
    await game.reconnect();
    await game.play(4, pace);
    await game.finish();
  } catch (error) {
    await game.abandon();
    throw error;
  }
}
