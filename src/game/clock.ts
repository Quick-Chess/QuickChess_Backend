/**
 * Chess clock arithmetic. Pure functions: the current time is always passed in as `now`
 * (milliseconds since 1970), so nothing here reads the system clock and tests control time.
 *
 * How it works without ticking: the stored numbers are the time left when the running clock
 * was started (`runningSince`). The running player's real time left is
 *   stored time − (now − runningSince)
 * and it is written back only when the clock stops or switches sides.
 */
import type {
  Clock,
  ClockView,
  Color,
  Game,
  GameView,
  Player,
  PlayerView,
  TimeControl,
} from './types.js';
import { buildBotView } from './bot.js';

/**
 * Takebacks (#94) or hints (#142) were used: the game is "Assisted", saved and replayable but
 * not counted in the stats. One rule for the game view, the saved game and the stats.
 */
export function isAssisted(game: Pick<Game, 'takebacks' | 'hintsUsed'>): boolean {
  return game.takebacks > 0 || game.hintsUsed > 0;
}

/** Hints per bot game (#142). Using any marks the game Assisted. */
export const HINTS_PER_GAME = 3;

export function getOppositeColor(color: Color): Color {
  return color === 'white' ? 'black' : 'white';
}

/** Both clocks full and stopped. */
export function createClock(timeControl: TimeControl): Clock {
  return {
    whiteMs: timeControl.initialMs,
    blackMs: timeControl.initialMs,
    running: null,
    runningSince: null,
  };
}

/** Time left for `color` at `now` (never below 0). */
export function getRemainingMs(clock: Clock, color: Color, now: number): number {
  const stored = color === 'white' ? clock.whiteMs : clock.blackMs;
  if (clock.running !== color || clock.runningSince === null) return stored;
  return Math.max(0, stored - (now - clock.runningSince));
}

/** Both clocks stopped, with the time left at `now` written in. */
export function stopClock(clock: Clock, now: number): Clock {
  return {
    whiteMs: getRemainingMs(clock, 'white', now),
    blackMs: getRemainingMs(clock, 'black', now),
    running: null,
    runningSince: null,
  };
}

/**
 * `mover` just played a move at `now`: stop their clock (adding the increment if it was
 * running) and start the opponent's. On White's first move no clock was running yet, so
 * White loses no time and gets no increment; Black's clock starts.
 */
export function switchClock(clock: Clock, mover: Color, now: number, incrementMs: number): Clock {
  const wasRunning = clock.running === mover;
  const stopped = stopClock(clock, now);
  if (wasRunning) {
    if (mover === 'white') stopped.whiteMs += incrementMs;
    else stopped.blackMs += incrementMs;
  }
  return { ...stopped, running: getOppositeColor(mover), runningSince: now };
}

/**
 * Run `color`'s clock from `now`, without an increment: the time the other side used so far is
 * written in and stays spent. After a takeback hands the turn back (#94).
 */
export function runClockFor(clock: Clock, color: Color, now: number): Clock {
  if (clock.running === color) return clock;
  return { ...stopClock(clock, now), running: color, runningSince: now };
}

/** The clocks as browsers see them: time left at `now`. */
export function buildClockView(clock: Clock, now: number): ClockView {
  return {
    whiteMs: getRemainingMs(clock, 'white', now),
    blackMs: getRemainingMs(clock, 'black', now),
    running: clock.running,
  };
}

export function buildPlayerView(player: Player): PlayerView {
  return { name: player.name };
}

/**
 * The game as browsers see it, with times as of `now`. Every field is listed, so a field added
 * to Game is not sent until it is added here too. `spectators`: how many are watching (#201), not
 * who.
 */
export function buildGameView(game: Game, now: number): GameView {
  const getMsLeft = (deadline: number | null) =>
    deadline === null ? null : Math.max(0, deadline - now);
  return {
    gameId: game.gameId,
    status: game.status,
    white: game.white && buildPlayerView(game.white),
    black: game.black && buildPlayerView(game.black),
    timeControl: game.timeControl,
    fen: game.fen,
    turn: game.turn,
    moves: game.moves,
    clock: buildClockView(game.clock, now),
    firstMoveMsLeft: getMsLeft(game.firstMoveDeadline),
    disconnectMsLeft: {
      white: getMsLeft(game.disconnectDeadline.white),
      black: getMsLeft(game.disconnectDeadline.black),
    },
    drawOffer: game.drawOffer,
    result: game.result,
    bot: buildBotView(game.bot),
    visibility: game.visibility,
    spectators: game.spectators.size,
    matchmaking: game.matchmaking,
    searchMsLeft: getMsLeft(game.searchDeadline),
    takebacks: game.takebacks,
    hintsUsed: game.hintsUsed,
    hintsLeft: game.bot ? Math.max(0, HINTS_PER_GAME - game.hintsUsed) : null,
    assisted: isAssisted(game),
    createdAt: game.createdAt,
    startedAt: game.startedAt,
    endedAt: game.endedAt,
  };
}
