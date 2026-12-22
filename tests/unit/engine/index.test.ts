/**
 * The app's one engine, from the settings (GitHub issue #59). The test settings
 * (tests/setup-env.ts) leave BOT_ENGINE at its default, stockfish, without STOCKFISH_PATH.
 */
import { afterEach, describe, expect, it } from '@jest/globals';
import {
  createEngineFromEnv,
  EngineUnavailableError,
  FakeEngine,
  getEngine,
  getEngineStatus,
  setEngine,
  startEngine,
  stopEngine,
} from '../../../src/engine/index.js';
import { STARTING_FEN } from '../../support/fake-engine-process.js';

afterEach(async () => {
  await stopEngine();
});

describe('the configured engine', () => {
  it('stockfish without STOCKFISH_PATH: a pool that says why it is unavailable, and starts nothing', async () => {
    const engine = createEngineFromEnv();
    expect(engine.status()).toMatchObject({
      kind: 'stockfish',
      state: 'unavailable',
      reason: 'STOCKFISH_PATH is not set',
      size: 1,
      started: 0,
    });
    await expect(engine.bestMove({ fen: STARTING_FEN, movetimeMs: 100 })).rejects.toBeInstanceOf(
      EngineUnavailableError,
    );
    await engine.stop();
  });

  it('startEngine builds it once; getEngine returns the same one', () => {
    const started = startEngine();
    expect(startEngine()).toBe(started);
    expect(getEngine()).toBe(started);
    expect(getEngineStatus()).toEqual(started.status());
  });

  it('getEngine builds it on first use when startEngine was not called', () => {
    expect(getEngine().status().kind).toBe('stockfish');
  });

  it('setEngine replaces it (tests); stopEngine stops it and the next use builds a new one', async () => {
    const fake = new FakeEngine();
    setEngine(fake);
    expect(getEngine()).toBe(fake);
    await expect(
      getEngine().bestMove({ fen: STARTING_FEN, movetimeMs: 10 }),
    ).resolves.toBeDefined();

    await stopEngine();
    expect(fake.status().state).toBe('unavailable');
    expect(getEngine()).not.toBe(fake);
  });

  it('stopEngine with no engine is a no-op', async () => {
    await stopEngine();
    await expect(stopEngine()).resolves.toBeUndefined();
  });
});
