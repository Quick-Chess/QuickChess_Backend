/**
 * Games service — creating, joining, playing and ending games.
 *
 * Live games are in memory (gameId → game). A server restart forgets them.
 * They leave memory:
 *   - waiting games nobody joins: removeStaleWaitingGames(), run by server.ts on a timer
 *   - finished games: when the rematch window ends (REMATCH_WINDOW_MS, or earlier when a
 *     player leaves; see closeFinishedGame). They are saved to the database when they finish
 *     (game-records.service.ts); "past games" are read from there.
 */
import { randomInt } from 'node:crypto';
import { canCheckmate, tryMove } from '../game/chess-rules.js';
import {
  newClock,
  opposite,
  remainingMs,
  stopClock,
  switchClock,
  toGameView,
} from '../game/clock.js';
import { generateGameId } from '../game/game-id.js';
import {
  DEFAULT_TIME_CONTROL,
  FIRST_MOVE_TIMEOUT_MS,
  DISCONNECT_TIMEOUT_MS,
  REMATCH_WINDOW_MS,
  STARTING_FEN,
  type Color,
  type Game,
  type GameResult,
  type GameSummary,
  type GameView,
  type MoveRequest,
  type Player,
} from '../game/types.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../lib/errors/index.js';
import { emitGameUpdated } from './game-events.js';
import { saveFinishedGame } from './game-records.service.js';

/** What the creator asks for. 'random' is decided by the server at creation time. */
export type ColorChoice = Color | 'random';

/** A game nobody joined within this time is removed. */
export const WAITING_GAME_TTL_MS = 30 * 60 * 1000; // 30 minutes

const games = new Map<string, Game>();

/** A game id not used by any current game. */
function newUniqueGameId(): string {
  // A collision is astronomically unlikely, but checking costs nothing.
  let gameId = generateGameId();
  while (games.has(gameId)) gameId = generateGameId();
  return gameId;
}

// ── Creating, finding, joining ───────────────────────────────────────────────

/** Create a game with the creator in their chosen seat. The other seat stays empty. */
export function createGame(creator: Player, colorChoice: ColorChoice): Game {
  const color: Color =
    colorChoice === 'random' ? (randomInt(2) === 0 ? 'white' : 'black') : colorChoice;

  const game: Game = {
    gameId: newUniqueGameId(),
    status: 'waiting',
    white: color === 'white' ? { ...creator } : null,
    black: color === 'black' ? { ...creator } : null,
    timeControl: { ...DEFAULT_TIME_CONTROL },
    fen: STARTING_FEN,
    turn: 'white',
    moves: [],
    clock: newClock(DEFAULT_TIME_CONTROL),
    firstMoveDeadline: null,
    disconnectDeadline: { white: null, black: null },
    drawOffer: null,
    result: null,
    rematch: { offeredBy: null, declinedBy: null, nextGameId: null, closed: false },
    rematchOf: null,
    createdAt: new Date(),
    startedAt: null,
    endedAt: null,
  };

  games.set(game.gameId, game);
  return game;
}

/** The game with this id. Throws 404 GAME_NOT_FOUND if there is none. */
export function getGame(gameId: string): Game {
  const game = games.get(gameId);
  if (!game) {
    throw new NotFoundError('Game not found', { code: 'GAME_NOT_FOUND' });
  }
  return game;
}

/**
 * The game as it may be sent to a browser, with times as of now. Always send this, never the
 * stored game: the stored clock numbers are only correct together with `runningSince`.
 */
export function viewOf(game: Game): GameView {
  return toGameView(game, Date.now());
}

/**
 * The game as this player sees it: viewOf() plus `yourColor`, so their page knows which side
 * of the board to show (the create and join responses).
 */
export function viewFor(game: Game, playerId: string): GameView & { yourColor?: Color } {
  return { ...viewOf(game), yourColor: colorOf(game, playerId) };
}

/** Which color this player plays in this game, or undefined if they are not a player. */
export function colorOf(game: Game, playerId: string): Color | undefined {
  if (game.white?.playerId === playerId) return 'white';
  if (game.black?.playerId === playerId) return 'black';
  return undefined;
}

/**
 * The game and this player's color in it: the start of every action by a player.
 *   404 GAME_NOT_FOUND  no such game
 *   403 NOT_A_PLAYER    the player is not in this game
 */
function playerGameOf(gameId: string, playerId: string): { game: Game; color: Color } {
  const game = getGame(gameId);
  const color = colorOf(game, playerId);
  if (!color) {
    throw new ForbiddenError('You are not a player in this game', { code: 'NOT_A_PLAYER' });
  }
  return { game, color };
}

/**
 * Take the empty seat. The game becomes 'active' and White has FIRST_MOVE_TIMEOUT_MS to make
 * the first move.
 *
 * Calling it again as someone who is already a player (the creator opening their own link,
 * or the joiner's browser retrying) is harmless: the game is returned unchanged.
 * Throws 404 GAME_NOT_FOUND, or 409 GAME_FULL if both seats are taken by other players.
 */
export function joinGame(gameId: string, player: Player): Game {
  const now = Date.now();
  const game = getGame(gameId);

  if (colorOf(game, player.playerId)) return game;

  if (game.status !== 'waiting') {
    throw new ConflictError('This game already has two players', { code: 'GAME_FULL' });
  }

  if (game.white === null) {
    game.white = { ...player };
  } else {
    game.black = { ...player };
  }
  game.status = 'active';
  game.startedAt = new Date(now);
  game.firstMoveDeadline = now + FIRST_MOVE_TIMEOUT_MS;
  scheduleGameTimer(game);

  // Tells the WebSocket layer, so the creator's browser learns "your opponent is here".
  emitGameUpdated(game);
  return game;
}

/**
 * Cancel a game nobody has joined yet: its creator is leaving the page. The game is removed
 * from memory, so its link stops working. Nothing is saved (no game was played).
 *   404 GAME_NOT_FOUND    no such game (e.g. already cancelled)
 *   403 NOT_A_PLAYER      only the creator may cancel it
 *   409 GAME_NOT_WAITING  someone has already joined (or it is over): it can't be cancelled
 */
export function cancelWaitingGame(gameId: string, playerId: string): void {
  const { game } = playerGameOf(gameId, playerId);
  if (game.status !== 'waiting') {
    throw new ConflictError('Your opponent has already joined this game', {
      code: 'GAME_NOT_WAITING',
    });
  }
  games.delete(gameId);
}

// ── Player actions ───────────────────────────────────────────────────────────

/**
 * The checks every in-game action starts with. Returns the game and the player's color.
 *
 *   404 GAME_NOT_FOUND / 403 NOT_A_PLAYER  see playerGameOf
 *   409 GAME_NOT_ACTIVE  the game has not started (still waiting for an opponent)
 *   409 GAME_OVER        the game has finished (including: time ran out a moment ago)
 */
function activeGameOf(gameId: string, playerId: string, now: number): { game: Game; color: Color } {
  const { game, color } = playerGameOf(gameId, playerId);

  // The game timer normally ends the game the moment a deadline passes, but an action can
  // arrive in the few milliseconds before that timer runs. The deadlines are the authority,
  // not the timer.
  if (endGameIfTimeIsUp(game, now)) emitGameUpdated(game);

  if (game.status === 'waiting') {
    throw new ConflictError('The game has not started yet', { code: 'GAME_NOT_ACTIVE' });
  }
  if (game.status === 'finished') {
    throw new ConflictError('The game is over', { code: 'GAME_OVER' });
  }
  return { game, color };
}

/**
 * Play a move for this player. On success the game is updated and both players are told.
 *
 * Checks: those of activeGameOf, then
 *   409 NOT_YOUR_TURN    it is the opponent's move
 *   400 ILLEGAL_MOVE     the chess rules don't allow it
 *
 * Clocks: no clock runs before White's first move. White's first move starts Black's clock;
 * from then on every move stops the mover's clock and starts the opponent's.
 * Opening move: White has FIRST_MOVE_TIMEOUT_MS for it or loses. After it, there is no move
 * time limit beyond the clock: a player who stops moving loses when their clock runs out.
 * A move can end the game (checkmate, stalemate, automatic draws).
 * Any move ends an open draw offer (declined by the opponent's move, withdrawn by the
 * offerer's).
 */
export function makeMove(gameId: string, playerId: string, request: MoveRequest): Game {
  const now = Date.now();
  const { game, color } = activeGameOf(gameId, playerId, now);

  if (game.turn !== color) {
    throw new ConflictError("It is your opponent's turn", { code: 'NOT_YOUR_TURN' });
  }

  const result = tryMove(STARTING_FEN, game.moves, request);
  if (!result.legal) {
    throw new BadRequestError(result.reason, { code: 'ILLEGAL_MOVE' });
  }

  game.fen = result.fen;
  game.turn = result.turn;

  // A draw offer lasts until the next move, whoever plays it: the opponent moving instead of
  // answering declines it, and the offerer moving withdraws it.
  game.drawOffer = null;

  game.clock = switchClock(game.clock, color, now, game.timeControl.incrementMs);
  // The move, with the mover's clock right after it (saved with the game at the end).
  game.moves.push({
    ...result.move,
    clockMsLeft: color === 'white' ? game.clock.whiteMs : game.clock.blackMs,
  });

  // The opening move ends the first-move deadline. From then on only the clocks (and the
  // disconnect rule) can end the game by time: a player who stops moving loses on time.
  game.firstMoveDeadline = null;

  if (result.ending) {
    finishGame(game, result.ending, now);
  } else {
    scheduleGameTimer(game);
  }

  emitGameUpdated(game);
  return game;
}

/** Resign: the opponent wins. Allowed at any time while the game is active. */
export function resign(gameId: string, playerId: string): Game {
  const now = Date.now();
  const { game, color } = activeGameOf(gameId, playerId, now);

  finishGame(game, { winner: opposite(color), reason: 'resignation' }, now);
  emitGameUpdated(game);
  return game;
}

/**
 * Offer a draw. The offer stays open until the opponent accepts or declines it, or until the
 * next move by either player (see makeMove).
 * If the opponent has already offered a draw, offering one back accepts theirs.
 *   409 DRAW_TOO_EARLY        no move has been played yet
 *   409 DRAW_ALREADY_OFFERED  you already have an open offer
 */
export function offerDraw(gameId: string, playerId: string): Game {
  const now = Date.now();
  const { game, color } = activeGameOf(gameId, playerId, now);

  if (game.moves.length === 0) {
    throw new ConflictError('A draw can be offered only after the first move', {
      code: 'DRAW_TOO_EARLY',
    });
  }
  if (game.drawOffer === opposite(color)) {
    finishGame(game, { winner: null, reason: 'draw_agreed' }, now);
  } else if (game.drawOffer === color) {
    throw new ConflictError('You have already offered a draw', { code: 'DRAW_ALREADY_OFFERED' });
  } else {
    game.drawOffer = color;
  }

  emitGameUpdated(game);
  return game;
}

/** Accept the opponent's draw offer: the game ends in a draw. 409 NO_DRAW_OFFER if none. */
export function acceptDraw(gameId: string, playerId: string): Game {
  const now = Date.now();
  const { game, color } = activeGameOf(gameId, playerId, now);
  requireOpponentDrawOffer(game, color);

  finishGame(game, { winner: null, reason: 'draw_agreed' }, now);
  emitGameUpdated(game);
  return game;
}

/** Decline the opponent's draw offer: the game goes on. 409 NO_DRAW_OFFER if none. */
export function declineDraw(gameId: string, playerId: string): Game {
  const now = Date.now();
  const { game, color } = activeGameOf(gameId, playerId, now);
  requireOpponentDrawOffer(game, color);

  game.drawOffer = null;
  emitGameUpdated(game);
  return game;
}

function requireOpponentDrawOffer(game: Game, color: Color): void {
  if (game.drawOffer !== opposite(color)) {
    throw new ConflictError('Your opponent has not offered a draw', { code: 'NO_DRAW_OFFER' });
  }
}

// ── Presence ─────────────────────────────────────────────────────────────────

/**
 * Record which players have the game open (at least one WebSocket connection in its room).
 * Called by the WebSocket layer whenever that may have changed. A player who goes away gets
 * DISCONNECT_TIMEOUT_MS to come back; coming back cancels it.
 * Does not emit (the caller sends the state). Returns true if anything changed.
 */
export function syncPresence(game: Game, present: Record<Color, boolean>): boolean {
  const now = Date.now();
  if (endGameIfTimeIsUp(game, now)) return true;
  if (game.status !== 'active') return false;

  let changed = false;
  for (const color of ['white', 'black'] as const) {
    const deadline = game.disconnectDeadline[color];
    if (present[color] && deadline !== null) {
      game.disconnectDeadline[color] = null;
      changed = true;
    } else if (!present[color] && deadline === null) {
      game.disconnectDeadline[color] = now + DISCONNECT_TIMEOUT_MS;
      changed = true;
    }
  }
  if (changed) scheduleGameTimer(game);
  return changed;
}

// ── Rematch ("play again") ───────────────────────────────────────────────────

/**
 * The checks every rematch action starts with: those of playerGameOf, then
 * 409 GAME_NOT_FINISHED (only a finished game can be played again).
 */
function finishedGameOf(gameId: string, playerId: string): { game: Game; color: Color } {
  const { game, color } = playerGameOf(gameId, playerId);
  if (endGameIfTimeIsUp(game, Date.now())) emitGameUpdated(game);
  if (game.status !== 'finished') {
    throw new ConflictError('The game is not over yet', { code: 'GAME_NOT_FINISHED' });
  }
  return { game, color };
}

/**
 * Offer the opponent another game. If they already offered one, this accepts theirs.
 * Harmless once the new game exists (returns the game unchanged).
 *   409 REMATCH_ALREADY_OFFERED  you already have an open offer
 */
export function offerRematch(gameId: string, playerId: string): Game {
  const { game, color } = finishedGameOf(gameId, playerId);
  if (game.rematch.nextGameId) return game;
  if (game.rematch.offeredBy === opposite(color)) return startRematch(game);
  if (game.rematch.offeredBy === color) {
    throw new ConflictError('You have already offered a rematch', {
      code: 'REMATCH_ALREADY_OFFERED',
    });
  }
  game.rematch.offeredBy = color;
  game.rematch.declinedBy = null;
  emitGameUpdated(game);
  return game;
}

/** Accept the opponent's rematch offer: the new game starts. 409 NO_REMATCH_OFFER if none. */
export function acceptRematch(gameId: string, playerId: string): Game {
  const { game, color } = finishedGameOf(gameId, playerId);
  if (game.rematch.nextGameId) return game;
  requireOpponentRematchOffer(game, color);
  return startRematch(game);
}

/** Decline the opponent's rematch offer. 409 NO_REMATCH_OFFER if none. */
export function declineRematch(gameId: string, playerId: string): Game {
  const { game, color } = finishedGameOf(gameId, playerId);
  requireOpponentRematchOffer(game, color);
  game.rematch.offeredBy = null;
  game.rematch.declinedBy = color;
  emitGameUpdated(game);
  return game;
}

function requireOpponentRematchOffer(game: Game, color: Color): void {
  if (game.rematch.offeredBy !== opposite(color)) {
    throw new ConflictError('Your opponent has not offered a rematch', {
      code: 'NO_REMATCH_OFFER',
    });
  }
}

/**
 * Create the new game: same players, colors swapped, already active (both are here), so the
 * first-move rule starts now. The old game records its id; its update tells both browsers.
 */
function startRematch(old: Game): Game {
  const now = Date.now();
  const next = createGame(old.black!, 'white');
  next.black = { ...old.white! };
  next.rematchOf = old.gameId;
  next.status = 'active';
  next.startedAt = new Date(now);
  next.firstMoveDeadline = now + FIRST_MOVE_TIMEOUT_MS;
  scheduleGameTimer(next);

  old.rematch = { offeredBy: null, declinedBy: null, nextGameId: next.gameId, closed: false };
  emitGameUpdated(old);
  return old;
}

// ── The rematch window ───────────────────────────────────────────────────────

/** Per finished game in memory: the timer that ends its rematch window. */
const rematchWindowTimers = new Map<string, NodeJS.Timeout>();

function startRematchWindow(game: Game): void {
  const timer = setTimeout(() => closeFinishedGame(game.gameId), REMATCH_WINDOW_MS);
  timer.unref();
  rematchWindowTimers.set(game.gameId, timer);
}

/**
 * End a finished game's rematch window and remove the game from server memory. Called when
 * REMATCH_WINDOW_MS has passed, and by the WebSocket layer when a player of the finished game
 * has no open connection to it any more (left the page, lost the network, or was already gone
 * when the game ended).
 *
 * The players' pages get one last update (rematch.closed = true) so they stop offering a
 * rematch. Afterwards the game id gives 404 GAME_NOT_FOUND; a saved game is in "past games".
 * Does nothing for a game that isn't finished or is already removed.
 */
export function closeFinishedGame(gameId: string): void {
  const game = games.get(gameId);
  if (game?.status !== 'finished') return;

  clearTimeout(rematchWindowTimers.get(gameId));
  rematchWindowTimers.delete(gameId);
  // Removed BEFORE the update is sent, so that whatever the update triggers sees it gone.
  games.delete(gameId);
  game.rematch.offeredBy = null;
  game.rematch.closed = true;
  emitGameUpdated(game);
}

// ── Deadlines: first move, disconnect, clocks ────────────────────────────────

/**
 * One timer per active game, set for whichever deadline comes first:
 *   - the first-move deadline, before White's opening move (missed → White loses)
 *   - a disconnected player's deadline (not back within 1 min → they lose)
 *   - the moment the running clock reaches zero (game lost on time)
 */
const gameTimers = new Map<string, NodeJS.Timeout>();

function cancelGameTimer(gameId: string): void {
  clearTimeout(gameTimers.get(gameId));
  gameTimers.delete(gameId);
}

/** (Re)start the game's timer for its next deadline, if it has one. */
function scheduleGameTimer(game: Game): void {
  cancelGameTimer(game.gameId);
  if (game.status !== 'active') return;

  const now = Date.now();
  const delays: number[] = [];
  if (game.firstMoveDeadline !== null) delays.push(game.firstMoveDeadline - now);
  for (const deadline of Object.values(game.disconnectDeadline)) {
    if (deadline !== null) delays.push(deadline - now);
  }
  if (game.clock.running) delays.push(remainingMs(game.clock, game.clock.running, now));
  if (delays.length === 0) return;
  const delay = Math.min(...delays);

  const timer = setTimeout(
    () => {
      gameTimers.delete(game.gameId);
      if (endGameIfTimeIsUp(game, Date.now())) {
        emitGameUpdated(game);
      } else {
        scheduleGameTimer(game); // timers can fire a millisecond early; try again
      }
    },
    Math.max(0, delay),
  );
  timer.unref(); // a pending deadline must not keep the process alive at shutdown
  gameTimers.set(game.gameId, timer);
}

/**
 * If a deadline has passed at `now`, finish the game:
 *   - opening move not played in time → White loses ('no_first_move')
 *   - a player disconnected for DISCONNECT_TIMEOUT_MS → they lose ('disconnected')
 *   - running clock at zero → that side loses on time, or it is a draw if the opponent has no
 *     way to checkmate (e.g. only a king left)
 * If several passed (e.g. the server was busy), the one that passed first decides.
 * Returns true if the game was finished by this call.
 */
function endGameIfTimeIsUp(game: Game, now: number): boolean {
  if (game.status !== 'active') return false;

  const { running } = game.clock;
  const clockZeroAt =
    running && game.clock.runningSince !== null
      ? game.clock.runningSince + (running === 'white' ? game.clock.whiteMs : game.clock.blackMs)
      : null;

  type Deadline = { at: number | null; reason: GameResult['reason']; loser: Color };
  const deadlines: Deadline[] = [
    { at: game.firstMoveDeadline, reason: 'no_first_move', loser: game.turn },
    { at: game.disconnectDeadline.white, reason: 'disconnected', loser: 'white' },
    { at: game.disconnectDeadline.black, reason: 'disconnected', loser: 'black' },
    { at: clockZeroAt, reason: 'timeout', loser: running ?? game.turn },
  ];
  const passed = deadlines
    .filter((d): d is Deadline & { at: number } => d.at !== null && now >= d.at)
    .sort((a, b) => a.at - b.at);

  const first = passed[0];
  if (!first) return false;

  const loser = first.loser;
  const winner = opposite(loser);
  if (first.reason === 'timeout' && !canCheckmate(game.fen, winner)) {
    finishGame(game, { winner: null, reason: 'timeout' }, now);
  } else {
    finishGame(game, { winner, reason: first.reason }, now);
  }
  return true;
}

function finishGame(game: Game, result: GameResult, now: number): void {
  game.status = 'finished';
  game.result = result;
  game.clock = stopClock(game.clock, now);
  game.firstMoveDeadline = null;
  game.disconnectDeadline = { white: null, black: null };
  game.drawOffer = null;
  game.endedAt = new Date(now);
  cancelGameTimer(game.gameId);
  // Into the database, by the save rules (in the background).
  saveFinishedGame(game);
  // The game stays in memory only for the rematch window.
  startRematchWindow(game);
}

// ── A player's current games ─────────────────────────────────────────────────

/**
 * The games in server memory this player is in that are waiting for an opponent or being
 * played, newest first, at most `limit` (the lobby's "your current games"). Goes through every
 * game in memory. Deadlines are checked first, so a game whose time ran out is left out.
 * Finished games are in "past games" (game-records.service.ts), read from the database.
 */
export function listCurrentGamesOf(playerId: string, limit = 10): GameSummary[] {
  const now = Date.now();
  const mine: GameSummary[] = [];

  for (const game of games.values()) {
    const yourColor = colorOf(game, playerId);
    if (!yourColor) continue;
    if (endGameIfTimeIsUp(game, now)) emitGameUpdated(game);
    if (game.status === 'finished') continue;

    mine.push({
      gameId: game.gameId,
      status: game.status,
      yourColor,
      opponent: game[opposite(yourColor)],
      movesPlayed: game.moves.length,
      createdAt: game.createdAt,
    });
  }

  return mine.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, limit);
}

// ── Housekeeping ─────────────────────────────────────────────────────────────

/**
 * Remove games that are still waiting for an opponent after WAITING_GAME_TTL_MS.
 * Returns how many were removed. `now` is a parameter so tests can control time.
 */
export function removeStaleWaitingGames(now: number = Date.now()): number {
  let removed = 0;
  for (const [gameId, game] of games) {
    if (game.status === 'waiting' && now - game.createdAt.getTime() > WAITING_GAME_TTL_MS) {
      games.delete(gameId);
      removed++;
    }
  }
  return removed;
}

/** Forget every game. For tests only. */
export function clearGames(): void {
  for (const gameId of gameTimers.keys()) cancelGameTimer(gameId);
  for (const timer of rematchWindowTimers.values()) clearTimeout(timer);
  rematchWindowTimers.clear();
  games.clear();
}
