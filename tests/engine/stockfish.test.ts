/**
 * The engine pool against REAL Stockfish (GitHub issue #63). Runs only when STOCKFISH_PATH
 * points at a Stockfish binary: the engine-tests workflow installs the pinned release with
 * scripts/install-stockfish.sh and runs `npm run test:engine`. Without it (every other run,
 * including the required Unit tests check) the suite is skipped.
 *
 *   STOCKFISH_PATH=/opt/stockfish/19/stockfish/stockfish npm run test:engine
 *
 * The stand-in engine (tests/integration/engine) covers the pool's logic; this suite checks that
 * the real program speaks UCI the way the pool expects: the handshake, best moves, strength
 * options, stopping, and a killed process being replaced.
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { ChildProcess } from 'node:child_process';
import { EnginePool } from '../../src/engine/engine-pool.js';
import { EngineAbortedError } from '../../src/engine/types.js';
import { spawnStockfish } from '../../src/engine/uci-engine.js';

// Read here, not through src/config/env.ts: the suite decides whether to run before any import
// of the app's configuration.
const STOCKFISH_PATH = process.env.STOCKFISH_PATH;
const withStockfish = STOCKFISH_PATH ? describe : describe.skip;

jest.setTimeout(30_000);

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
/** White to move: Rd8 is mate (the king is boxed in by its own pawns). */
const MATE_IN_ONE = '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1';

const pools: EnginePool[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.stop()));
  children.splice(0);
});

function stockfishPool(size = 1) {
  const spawn = spawnStockfish(STOCKFISH_PATH ?? 'stockfish');
  const pool = new EnginePool({
    size,
    queueTimeoutMs: 10_000,
    maxMovetimeMs: 1_500,
    hashMb: 16,
    spawn: () => {
      const child = spawn() as ChildProcess;
      children.push(child);
      return child;
    },
  });
  pools.push(pool);
  return pool;
}

async function eventually(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

withStockfish('real Stockfish', () => {
  it('the handshake: its name and the UCI_Elo range custom strengths use', async () => {
    const info = await stockfishPool().warmUp();

    expect(info.name).toMatch(/^Stockfish \d+/);
    expect(info.elo).toBeDefined();
    expect(info.elo!.min).toBeLessThan(info.elo!.max);
    expect(info.elo!.max).toBeGreaterThan(2500);
  });

  it('finds the mate in one', async () => {
    const result = await stockfishPool().bestMove({ fen: MATE_IN_ONE, movetimeMs: 300 });

    expect(result.uciMove).toBe('d1d8');
    expect(result.mateIn).toBe(1);
  });

  it('plays a legal opening move within its think time, after moves already played', async () => {
    const started = Date.now();
    const result = await stockfishPool().bestMove({
      fen: START,
      moves: ['e2e4', 'e7e5'],
      movetimeMs: 200,
    });

    expect(result.uciMove).toMatch(/^[a-h][1-8][a-h][1-8][qrbn]?$/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('the strength options are accepted: a skill level and a calibrated Elo', async () => {
    const pool = stockfishPool();
    const { elo } = await pool.warmUp();

    await expect(
      pool.bestMove({ fen: START, movetimeMs: 100, strength: { skillLevel: 0 } }),
    ).resolves.toHaveProperty('uciMove');
    await expect(
      pool.bestMove({ fen: START, movetimeMs: 100, strength: { elo: elo!.min } }),
    ).resolves.toHaveProperty('uciMove');
  });

  it('several best lines (multiPV), best first', async () => {
    const result = await stockfishPool().bestMove({ fen: START, movetimeMs: 300, multiPv: 3 });

    expect(result.lines.map((line) => line.rank)).toEqual([1, 2, 3]);
    expect(new Set(result.lines.map((line) => line.uciMove)).size).toBe(3);
  });

  it('evaluate(): a winning side is scored as winning', async () => {
    const evaluation = await stockfishPool().evaluate(MATE_IN_ONE, 300);

    expect(evaluation.mateIn ?? 0).toBeGreaterThan(0);
  });

  it('an abort stops the search; the same process serves the next request', async () => {
    const pool = stockfishPool();
    await pool.warmUp();
    const controller = new AbortController();
    const running = pool.bestMove({ fen: START, movetimeMs: 1_500, signal: controller.signal });
    await eventually(() => pool.status().busy === 1);

    controller.abort();

    await expect(running).rejects.toBeInstanceOf(EngineAbortedError);
    await expect(pool.bestMove({ fen: START, movetimeMs: 100 })).resolves.toHaveProperty('uciMove');
    expect(children).toHaveLength(1);
  });

  it('a killed process is replaced: the next request is answered by a new one', async () => {
    const pool = stockfishPool();
    await pool.warmUp();
    const first = children[0]!;

    first.kill('SIGKILL');
    await eventually(() => first.exitCode !== null || first.signalCode !== null);

    await expect(pool.bestMove({ fen: START, movetimeMs: 100 })).resolves.toHaveProperty('uciMove');
    expect(children.length).toBeGreaterThanOrEqual(2);
  });

  it('a pool of two answers two searches at once', async () => {
    const pool = stockfishPool(2);

    const answers = await Promise.all([
      pool.bestMove({ fen: START, movetimeMs: 300, gameId: 'a' }),
      pool.bestMove({ fen: MATE_IN_ONE, movetimeMs: 300, gameId: 'b' }),
    ]);

    expect(answers[1].uciMove).toBe('d1d8');
    expect(children).toHaveLength(2);
  });
});
