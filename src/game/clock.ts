/**
 * Chess clock arithmetic. Pure functions: the current time is always passed in as `now`
 * (milliseconds since 1970), so nothing here reads the system clock and tests control time.
 *
 * How it works without ticking: the stored numbers are the time left when the running clock
 * was started (`runningSince`). The running player's real time left is
 *   stored time − (now − runningSince)
 * and it is written back only when the clock stops or switches sides.
 */
import type { Clock, ClockView, Color, Game, GameView, TimeControl } from './types.js';

export function opposite(color: Color): Color {
  return color === 'white' ? 'black' : 'white';
}

/** Both clocks full and stopped. */
export function newClock(timeControl: TimeControl): Clock {
  return {
    whiteMs: timeControl.initialMs,
    blackMs: timeControl.initialMs,
    running: null,
    runningSince: null,
  };
}

/** Time left for `color` at `now` (never below 0). */
export function remainingMs(clock: Clock, color: Color, now: number): number {
  const stored = color === 'white' ? clock.whiteMs : clock.blackMs;
  if (clock.running !== color || clock.runningSince === null) return stored;
  return Math.max(0, stored - (now - clock.runningSince));
}

/** Both clocks stopped, with the time left at `now` written in. */
export function stopClock(clock: Clock, now: number): Clock {
  return {
    whiteMs: remainingMs(clock, 'white', now),
    blackMs: remainingMs(clock, 'black', now),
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
  return { ...stopped, running: opposite(mover), runningSince: now };
}

/** The clocks as browsers see them: time left at `now`. */
export function clockView(clock: Clock, now: number): ClockView {
  return {
    whiteMs: remainingMs(clock, 'white', now),
    blackMs: remainingMs(clock, 'black', now),
    running: clock.running,
  };
}

/** The game as browsers see it: the same, with the clocks and first-move time as of `now`. */
export function toGameView(game: Game, now: number): GameView {
  const { firstMoveDeadline, disconnectDeadline, clock, ...rest } = game;
  const msLeft = (deadline: number | null | undefined) =>
    deadline == null ? null : Math.max(0, deadline - now);
  return {
    ...rest,
    clock: clockView(clock, now),
    firstMoveMsLeft: msLeft(firstMoveDeadline),
    disconnectMsLeft: {
      white: msLeft(disconnectDeadline?.white),
      black: msLeft(disconnectDeadline?.black),
    },
  };
}
