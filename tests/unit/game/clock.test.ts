import { describe, expect, it } from '@jest/globals';
import {
  clockView,
  newClock,
  remainingMs,
  stopClock,
  switchClock,
  toGameView,
} from '../../../src/game/clock.js';
import type { Clock, Game } from '../../../src/game/types.js';

const T0 = 1_000_000; // an arbitrary "now"
const TEN_MIN = 600_000;

describe('newClock', () => {
  it('both full, nothing running', () => {
    expect(newClock({ initialMs: TEN_MIN, incrementMs: 0 })).toEqual({
      whiteMs: TEN_MIN,
      blackMs: TEN_MIN,
      running: null,
      runningSince: null,
    });
  });
});

describe('remainingMs', () => {
  const clock: Clock = { whiteMs: 60_000, blackMs: 50_000, running: 'white', runningSince: T0 };

  it('the running side loses the time passed since runningSince', () => {
    expect(remainingMs(clock, 'white', T0 + 15_000)).toBe(45_000);
  });

  it('the stopped side keeps its stored time', () => {
    expect(remainingMs(clock, 'black', T0 + 15_000)).toBe(50_000);
  });

  it('never goes below 0', () => {
    expect(remainingMs(clock, 'white', T0 + 90_000)).toBe(0);
  });
});

describe('switchClock', () => {
  it('stops the mover, writes in their time left, starts the opponent', () => {
    const clock: Clock = { whiteMs: 60_000, blackMs: 50_000, running: 'white', runningSince: T0 };

    expect(switchClock(clock, 'white', T0 + 4_000, 0)).toEqual({
      whiteMs: 56_000,
      blackMs: 50_000,
      running: 'black',
      runningSince: T0 + 4_000,
    });
  });

  it('adds the increment to the mover when their clock was running', () => {
    const clock: Clock = { whiteMs: 60_000, blackMs: 50_000, running: 'white', runningSince: T0 };

    expect(switchClock(clock, 'white', T0 + 4_000, 2_000).whiteMs).toBe(58_000);
  });

  it("White's first move: no time used, no increment, Black's clock starts", () => {
    const clock = newClock({ initialMs: TEN_MIN, incrementMs: 2_000 });

    // White thought for 30 s, but no clock was running yet.
    expect(switchClock(clock, 'white', T0 + 30_000, 2_000)).toEqual({
      whiteMs: TEN_MIN,
      blackMs: TEN_MIN,
      running: 'black',
      runningSince: T0 + 30_000,
    });
  });

  it("Black's first move costs Black the time taken and starts White's clock", () => {
    const clock: Clock = { whiteMs: TEN_MIN, blackMs: TEN_MIN, running: 'black', runningSince: T0 };

    expect(switchClock(clock, 'black', T0 + 7_000, 0)).toEqual({
      whiteMs: TEN_MIN,
      blackMs: TEN_MIN - 7_000,
      running: 'white',
      runningSince: T0 + 7_000,
    });
  });
});

describe('stopClock / clockView', () => {
  const clock: Clock = { whiteMs: 60_000, blackMs: 50_000, running: 'black', runningSince: T0 };

  it('stopClock freezes the time left', () => {
    expect(stopClock(clock, T0 + 10_000)).toEqual({
      whiteMs: 60_000,
      blackMs: 40_000,
      running: null,
      runningSince: null,
    });
  });

  it('toGameView: clocks as of now, firstMoveMsLeft instead of the deadline', () => {
    const game = {
      gameId: 'ABCDEFGH',
      clock,
      firstMoveDeadline: T0 + 60_000,
    } as unknown as Game;

    const view = toGameView(game, T0 + 15_000);

    expect(view.firstMoveMsLeft).toBe(45_000);
    expect(view.clock).toEqual({ whiteMs: 60_000, blackMs: 35_000, running: 'black' });
    expect(view).not.toHaveProperty('firstMoveDeadline');
  });

  it('toGameView: firstMoveMsLeft is null without a deadline, never below 0 after it', () => {
    const noDeadline = { clock, firstMoveDeadline: null } as unknown as Game;
    const passed = { clock, firstMoveDeadline: T0 } as unknown as Game;

    expect(toGameView(noDeadline, T0).firstMoveMsLeft).toBeNull();
    expect(toGameView(passed, T0 + 5_000).firstMoveMsLeft).toBe(0);
  });

  it('clockView = time left now, and who is running (no runningSince)', () => {
    expect(clockView(clock, T0 + 10_000)).toEqual({
      whiteMs: 60_000,
      blackMs: 40_000,
      running: 'black',
    });
  });
});
