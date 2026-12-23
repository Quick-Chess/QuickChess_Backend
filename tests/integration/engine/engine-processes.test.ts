/**
 * The engine pool with REAL child processes (GitHub issue #59): spawn, pipes, kills and shutdown
 * as in production, with a stand-in UCI engine (tests/support/fake-stockfish.mjs) instead of
 * Stockfish. The unit tests (tests/unit/engine) cover the logic on a simulated process.
 *
 * Starting a Node process can take seconds while the whole suite runs in parallel (real
 * Stockfish starts in ~50 ms), so the queue timeout and test time limits here are generous, and
 * the tests wait for states (a search running, a process gone) instead of sleeping.
 */
import { getPriority } from 'node:os';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EnginePool, type EnginePoolOptions } from '../../../src/engine/engine-pool.js';
import { EngineAbortedError, EngineError, EngineFailedError } from '../../../src/engine/types.js';
import { spawnStockfish } from '../../../src/engine/uci-engine.js';
import { STARTING_FEN } from '../../support/fake-engine-process.js';

jest.setTimeout(30_000);

const SCRIPT = fileURLToPath(new URL('../../support/fake-stockfish.mjs', import.meta.url));

const pools: EnginePool[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.stop()));
  for (const child of children.splice(0)) if (isRunning(child)) child.kill('SIGKILL');
});

/** A pool whose processes run the stand-in engine; every child is recorded. */
function realPool(
  path = process.execPath,
  args: string[] = [SCRIPT],
  extra: Partial<EnginePoolOptions> = {},
) {
  const spawn = spawnStockfish(path, args);
  const pool = new EnginePool({
    size: 1,
    queueTimeoutMs: 20_000,
    // Starting Node under the full suite's load can take seconds (Stockfish: ~50 ms), #155.
    handshakeTimeoutMs: 20_000,
    // Normal priority: a low-priority child on a machine busy with the test run can be starved
    // past its search deadline (#155). Production keeps the engine below normal priority.
    lowPriority: false,
    maxMovetimeMs: 1_500,
    hashMb: 16,
    spawn: () => {
      const child = spawn() as ChildProcess;
      children.push(child);
      return child;
    },
    ...extra,
  });
  pools.push(pool);
  return pool;
}

function isRunning(child: ChildProcess): boolean {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return false;
  try {
    process.kill(child.pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Wait until `check` is true (a process exiting takes a few ms). */
async function eventually(check: () => boolean, timeoutMs = 15_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('engine pool with real processes', () => {
  it('starts a process on the first request, does the handshake and plays', async () => {
    const pool = realPool();
    expect(children).toHaveLength(0);

    const white = await pool.bestMove({ fen: STARTING_FEN, movetimeMs: 100, gameId: 'AbCd2345' });
    expect(white).toMatchObject({ uciMove: 'e2e4', evalCp: 12 });
    const black = await pool.bestMove({ fen: STARTING_FEN, moves: ['e2e4'], movetimeMs: 100 });
    expect(black.uciMove).toBe('e7e5');

    expect(children).toHaveLength(1); // the same process for both
    expect(isRunning(children[0]!)).toBe(true);
    expect(pool.status()).toMatchObject({
      state: 'ready',
      started: 1,
      info: { name: 'FakeFish 1', elo: { min: 1320, max: 3190 } },
    });
  });

  it('runs the engine below normal OS priority by default; lowPriority: false keeps it normal (#155)', async () => {
    const low = realPool(process.execPath, [SCRIPT], { lowPriority: true });
    await low.bestMove({ fen: STARTING_FEN, movetimeMs: 100 });
    expect(getPriority(children[0]!.pid!)).toBe(10); // below normal (Windows) / nice 10
    const normal = realPool();
    await normal.bestMove({ fen: STARTING_FEN, movetimeMs: 100 });
    expect(getPriority(children[1]!.pid!)).toBe(0);
  });

  it('evaluate() returns the score from a real search', async () => {
    const pool = realPool();
    await expect(pool.evaluate(STARTING_FEN, 100)).resolves.toEqual({ evalCp: 12 });
  });

  it('an abort stops the search; the process stays and serves the next request', async () => {
    const pool = realPool();
    const controller = new AbortController();
    const search = pool.bestMove({
      fen: STARTING_FEN,
      movetimeMs: 1_000,
      signal: controller.signal,
    });
    controller.abort();
    await expect(search).rejects.toBeInstanceOf(EngineAbortedError);
    await expect(pool.bestMove({ fen: STARTING_FEN, movetimeMs: 100 })).resolves.toMatchObject({
      uciMove: 'e2e4',
    });
    expect(children).toHaveLength(1);
  });

  it('a process that stops answering is killed at the deadline and replaced', async () => {
    const pool = realPool();
    await pool.bestMove({ fen: STARTING_FEN, movetimeMs: 100 }); // started and working
    const stuck = pool.bestMove({ fen: STARTING_FEN, movetimeMs: 100, depth: 42 });
    await expect(stuck).rejects.toBeInstanceOf(EngineFailedError); // after 100 + 500 + 500 ms
    await eventually(() => !isRunning(children[0]!));

    await expect(pool.bestMove({ fen: STARTING_FEN, movetimeMs: 100 })).resolves.toMatchObject({
      uciMove: 'e2e4',
    });
    expect(children).toHaveLength(2);
    expect(pool.status()).toMatchObject({ state: 'degraded', restartsLastMinute: 1 });
  });

  it('stop() leaves no process behind: quit, or a kill for one that ignores quit', async () => {
    const pool = realPool();
    await pool.bestMove({ fen: STARTING_FEN, movetimeMs: 100 });
    await pool.stop();
    await eventually(() => !isRunning(children[0]!));
    expect(children[0]!.exitCode).toBe(0); // it quit by itself

    const stubborn = realPool();
    const running = stubborn.bestMove({ fen: STARTING_FEN, movetimeMs: 1_500, depth: 42 });
    await eventually(() => stubborn.status().busy === 1); // started, handshake done, searching
    const failed = expect(running).rejects.toThrow('did not quit in time'); // killed, not left
    await stubborn.stop(); // resolves: shutdown succeeds once the process is gone
    await failed;
    await eventually(() => !isRunning(children[1]!));
  });

  it('a missing binary fails the request with an engine error; the server keeps running', async () => {
    const pool = realPool('/no/such/stockfish-binary', []);
    await expect(pool.bestMove({ fen: STARTING_FEN, movetimeMs: 100 })).rejects.toBeInstanceOf(
      EngineError,
    );
    expect(pool.status().state).not.toBe('ready');
  });
});
