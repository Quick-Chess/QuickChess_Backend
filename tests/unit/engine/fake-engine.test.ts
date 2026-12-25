/** The scripted engine for tests, development and the end-to-end suite (GitHub issue #59). */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { FakeEngine, fakeLineScript } from '../../../src/engine/fake-engine.js';
import {
  EngineAbortedError,
  EngineFailedError,
  EngineRequestError,
  EngineUnavailableError,
} from '../../../src/engine/types.js';
import { STARTING_FEN } from '../../support/fake-engine-process.js';

// Fool's mate: 1.f3 e5 2.g4 Qh4#, white is mated and has no legal move.
const FOOLS_MATE = ['f2f3', 'e7e5', 'g2g4', 'd8h4'];
const PROMOTION_FEN = '8/P6k/8/8/8/8/8/K7 w - - 0 1';

afterEach(() => {
  jest.useRealTimers();
});

describe('FakeEngine', () => {
  it('without a script: the first legal move in UCI order, evaluation 0, and it records the request', async () => {
    const engine = new FakeEngine();
    const result = await engine.bestMove({ fen: STARTING_FEN, movetimeMs: 100 });
    expect(result).toEqual({
      uciMove: 'a2a3',
      lines: [{ rank: 1, uciMove: 'a2a3', pv: ['a2a3'], evalCp: 0, depth: 1 }],
      evalCp: 0,
      searchMs: 0,
      waitedMs: 0,
    });
    expect(engine.requests).toEqual([{ fen: STARTING_FEN, movetimeMs: 100 }]);
  });

  it('plays from the position after the given moves (also promotions)', async () => {
    const engine = new FakeEngine({ move: () => 'a7a8q' });
    await expect(engine.bestMove({ fen: PROMOTION_FEN, movetimeMs: 10 })).resolves.toMatchObject({
      uciMove: 'a7a8q',
    });
    const reply = await new FakeEngine().bestMove({
      fen: STARTING_FEN,
      moves: ['e2e4'],
      movetimeMs: 10,
    });
    expect(reply.uciMove).toBe('a7a5'); // black's first move in UCI order
  });

  it('scripted moves and evaluations; evaluate() returns the score', async () => {
    const engine = new FakeEngine({ move: () => 'e2e4', evalCp: () => 35 });
    await expect(engine.bestMove({ fen: STARTING_FEN, movetimeMs: 10 })).resolves.toMatchObject({
      uciMove: 'e2e4',
      evalCp: 35,
    });
    await expect(engine.evaluate(STARTING_FEN, 10)).resolves.toEqual({ evalCp: 35 });
  });

  it('a scripted illegal move fails like a broken engine', async () => {
    const engine = new FakeEngine({ move: () => 'e2e5' });
    await expect(engine.bestMove({ fen: STARTING_FEN, movetimeMs: 10 })).rejects.toBeInstanceOf(
      EngineFailedError,
    );
  });

  it('no legal move (mate) or an invalid position → EngineRequestError', async () => {
    const engine = new FakeEngine();
    await expect(
      engine.bestMove({ fen: STARTING_FEN, moves: FOOLS_MATE, movetimeMs: 10 }),
    ).rejects.toBeInstanceOf(EngineRequestError);
    await expect(engine.bestMove({ fen: 'not a fen', movetimeMs: 10 })).rejects.toBeInstanceOf(
      EngineRequestError,
    );
  });

  it('thinks for delayMs and counts as busy meanwhile', async () => {
    jest.useFakeTimers();
    const engine = new FakeEngine({ delayMs: 500 });
    const result = engine.bestMove({ fen: STARTING_FEN, movetimeMs: 10 });
    expect(engine.status().busy).toBe(1);
    await jest.advanceTimersByTimeAsync(499);
    expect(engine.status().busy).toBe(1);
    await jest.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({ searchMs: 500 });
    expect(engine.status().busy).toBe(0);
  });

  it("failNext('crash'): only the next search fails", async () => {
    const engine = new FakeEngine();
    engine.failNext('crash');
    await expect(engine.bestMove({ fen: STARTING_FEN, movetimeMs: 10 })).rejects.toBeInstanceOf(
      EngineFailedError,
    );
    await expect(engine.bestMove({ fen: STARTING_FEN, movetimeMs: 10 })).resolves.toBeDefined();
  });

  it("failNext('hang'): never answers until aborted", async () => {
    const engine = new FakeEngine();
    engine.failNext('hang');
    const controller = new AbortController();
    const result = engine.bestMove({
      fen: STARTING_FEN,
      movetimeMs: 10,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(engine.status().busy).toBe(1);
    controller.abort();
    await expect(result).rejects.toBeInstanceOf(EngineAbortedError);
    expect(engine.status().busy).toBe(0);
  });

  it('an already aborted request is refused at once; an abort during the delay cancels it', async () => {
    const engine = new FakeEngine({ delayMs: 1_000 });
    await expect(
      engine.bestMove({ fen: STARTING_FEN, movetimeMs: 10, signal: AbortSignal.abort() }),
    ).rejects.toBeInstanceOf(EngineAbortedError);
    expect(engine.requests).toHaveLength(0);

    jest.useFakeTimers();
    const controller = new AbortController();
    const result = engine.bestMove({
      fen: STARTING_FEN,
      movetimeMs: 10,
      signal: controller.signal,
    });
    controller.abort();
    await expect(result).rejects.toBeInstanceOf(EngineAbortedError);
    await jest.advanceTimersByTimeAsync(1_000); // the cancelled timer never resolves it
    expect(engine.status().busy).toBe(0);
  });

  it('status: a ready fake engine; after stop(), unavailable and refusing work', async () => {
    const engine = new FakeEngine();
    expect(engine.status()).toEqual({
      state: 'ready',
      kind: 'fake',
      size: 1,
      started: 1,
      busy: 0,
      queued: 0,
      restartsLastMinute: 0,
      restartsLast24h: 0,
      info: { name: 'Fake engine', elo: { min: 1320, max: 3190 } },
    });
    await engine.stop();
    expect(engine.status()).toMatchObject({ state: 'unavailable', reason: 'stopped' });
    await expect(engine.bestMove({ fen: STARTING_FEN, movetimeMs: 10 })).rejects.toBeInstanceOf(
      EngineUnavailableError,
    );
  });
});

describe('FakeEngine.warmUp (#62)', () => {
  it('reports Stockfish 17’s Elo range, so custom strengths work; refuses after stop()', async () => {
    const engine = new FakeEngine();
    await expect(engine.warmUp()).resolves.toEqual({
      name: 'Fake engine',
      elo: { min: 1320, max: 3190 },
    });
    await engine.stop();
    await expect(engine.warmUp()).rejects.toThrow('shutting down');
  });
});

describe('fakeLineScript (BOT_FAKE_LINE, #60)', () => {
  const engine = new FakeEngine(fakeLineScript(['e7e5', 'd8h4']));
  const play = (moves: string[]) =>
    engine.bestMove({ fen: STARTING_FEN, moves, movetimeMs: 100 }).then((r) => r.uciMove);

  it('the bot’s n-th move is the line’s n-th, whichever side it plays', async () => {
    expect(await play(['f2f3'])).toBe('e7e5'); // the bot's 1st move (Black)
    expect(await play(['f2f3', 'e7e5', 'g2g4'])).toBe('d8h4'); // its 2nd: mate
  });

  it('an illegal planned move, or the end of the line: the first legal move', async () => {
    expect(await play(['e2e4', 'e7e5', 'd2d4'])).toBe('d8h4'); // still legal here
    expect(await play(['e2e4', 'e7e6', 'd1h5', 'g7g6', 'h5h4'])).toBe('a7a5'); // Qh4 blocked: a7a5 is first in UCI order
    expect(await play(['e2e4', 'e7e5', 'd2d4', 'd8h4', 'g1f3', 'h4e4', 'f1e2'])).toBe('a7a5'); // past the line
  });
});
