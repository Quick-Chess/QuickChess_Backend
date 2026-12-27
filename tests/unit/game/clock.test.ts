import { describe, expect, it } from '@jest/globals';
import {
  buildClockView,
  createClock,
  getRemainingMs,
  stopClock,
  switchClock,
  buildGameView,
} from '../../../src/game/clock.js';
import type { Clock, Game } from '../../../src/game/types.js';

const T0 = 1_000_000; // an arbitrary "now"
const TEN_MIN = 600_000;

describe('createClock', () => {
  it('both full, nothing running', () => {
    expect(createClock({ initialMs: TEN_MIN, incrementMs: 0 })).toEqual({
      whiteMs: TEN_MIN,
      blackMs: TEN_MIN,
      running: null,
      runningSince: null,
    });
  });
});

describe('getRemainingMs', () => {
  const clock: Clock = { whiteMs: 60_000, blackMs: 50_000, running: 'white', runningSince: T0 };

  it('the running side loses the time passed since runningSince', () => {
    expect(getRemainingMs(clock, 'white', T0 + 15_000)).toBe(45_000);
  });

  it('the stopped side keeps its stored time', () => {
    expect(getRemainingMs(clock, 'black', T0 + 15_000)).toBe(50_000);
  });

  it('never goes below 0', () => {
    expect(getRemainingMs(clock, 'white', T0 + 90_000)).toBe(0);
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
    const clock = createClock({ initialMs: TEN_MIN, incrementMs: 2_000 });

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

describe('stopClock / buildClockView', () => {
  const clock: Clock = { whiteMs: 60_000, blackMs: 50_000, running: 'black', runningSince: T0 };

  it('stopClock freezes the time left', () => {
    expect(stopClock(clock, T0 + 10_000)).toEqual({
      whiteMs: 60_000,
      blackMs: 40_000,
      running: null,
      runningSince: null,
    });
  });

  const noDisconnect = { white: null, black: null };

  it('buildGameView: clocks and deadlines as time left now', () => {
    const game = {
      gameId: 'ABCDEFGH',
      clock,
      spectators: new Map([['u1', { name: 'carol' }]]),
      firstMoveDeadline: T0 + 60_000,
      disconnectDeadline: { white: null, black: T0 + 60_000 },
    } as unknown as Game;

    const view = buildGameView(game, T0 + 15_000);

    expect(view.firstMoveMsLeft).toBe(45_000);
    expect(view.disconnectMsLeft).toEqual({ white: null, black: 45_000 });
    expect(view.clock).toEqual({ whiteMs: 60_000, blackMs: 35_000, running: 'black' });
    expect(view).not.toHaveProperty('firstMoveDeadline');
    expect(view).not.toHaveProperty('disconnectDeadline');
    // How many watch, never who (#220: the spectators are kept on the game).
    expect(view.spectators).toBe(1);
  });

  it('buildGameView: firstMoveMsLeft is null without a deadline, never below 0 after it', () => {
    const noDeadline = {
      clock,
      firstMoveDeadline: null,
      disconnectDeadline: noDisconnect,
      spectators: new Map(),
    } as unknown as Game;
    const passed = {
      clock,
      firstMoveDeadline: T0,
      disconnectDeadline: noDisconnect,
      spectators: new Map(),
    } as unknown as Game;

    expect(buildGameView(noDeadline, T0).firstMoveMsLeft).toBeNull();
    expect(buildGameView(passed, T0 + 5_000).firstMoveMsLeft).toBe(0);
  });

  it('buildClockView = time left now, and who is running (no runningSince)', () => {
    expect(buildClockView(clock, T0 + 10_000)).toEqual({
      whiteMs: 60_000,
      blackMs: 40_000,
      running: 'black',
    });
  });
});
