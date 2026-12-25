import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  EnginePool,
  MAX_RESTARTS_PER_MINUTE,
  type EnginePoolOptions,
} from '../../../src/engine/engine-pool.js';
import {
  EngineAbortedError,
  EngineBusyError,
  EngineFailedError,
  EngineRequestError,
  EngineUnavailableError,
  type SearchRequest,
} from '../../../src/engine/types.js';
import {
  fakeSpawner,
  STARTING_FEN,
  type FakeEngineProcess,
  type FakeProcessOptions,
} from '../../support/fake-engine-process.js';

/** A pool on fake processes. `answerOnGo: false` → searches wait until the test answers them. */
function pool(
  options: Partial<EnginePoolOptions> = {},
  processOptions: FakeProcessOptions | (() => FakeProcessOptions) = {},
) {
  const spawner = fakeSpawner(processOptions);
  const enginePool = new EnginePool({
    size: 1,
    queueTimeoutMs: 3_000,
    maxMovetimeMs: 1_500,
    hashMb: 16,
    spawn: spawner.spawn,
    ...options,
  });
  return { enginePool, ...spawner };
}

const manual: FakeProcessOptions = { onGo: () => {} }; // the test answers each search itself
const request = (extra: Partial<SearchRequest> = {}): SearchRequest => ({
  fen: STARTING_FEN,
  movetimeMs: 300,
  ...extra,
});

/** Let promise callbacks (handshake, dispatch) run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Answer the search running on `process` with this move. */
function answer(process: FakeEngineProcess, move: string): void {
  process.send(`info depth 5 score cp 0 pv ${move}`, `bestmove ${move}`);
}

describe('EnginePool', () => {
  it('starts no process until the first request, then reuses it', async () => {
    const { enginePool, processes } = pool();
    expect(processes).toHaveLength(0);
    expect(enginePool.status()).toMatchObject({
      state: 'ready',
      kind: 'stockfish',
      size: 1,
      started: 0,
      busy: 0,
      queued: 0,
    });

    await expect(enginePool.bestMove(request())).resolves.toMatchObject({ uciMove: 'e2e4' });
    await expect(enginePool.bestMove(request())).resolves.toMatchObject({ uciMove: 'e2e4' });
    expect(processes).toHaveLength(1);
    expect(enginePool.status()).toMatchObject({
      started: 1,
      info: { name: 'Stockfish 17', elo: { min: 1320, max: 3190 } },
    });
    await enginePool.stop();
  });

  it('warmUp starts one process and reports the engine, without a search (#62)', async () => {
    const { enginePool, processes } = pool({ size: 2 });
    const info = { name: 'Stockfish 17', elo: { min: 1320, max: 3190 } };
    await expect(enginePool.warmUp()).resolves.toEqual(info);
    expect(processes).toHaveLength(1);
    expect(processes[0]!.commands).not.toContain('go movetime 300');
    // Known now: no new process, the same answer.
    await expect(enginePool.warmUp()).resolves.toEqual(info);
    expect(processes).toHaveLength(1);
    expect(enginePool.status().info).toEqual(info);
    await enginePool.stop();
  });

  it('warmUp: unavailable without a binary, or when the process never answers its handshake', async () => {
    const unconfigured = new EnginePool({
      size: 1,
      queueTimeoutMs: 3_000,
      maxMovetimeMs: 1_500,
      hashMb: 16,
      spawn: undefined,
      unavailableReason: 'STOCKFISH_PATH is not set',
    });
    await expect(unconfigured.warmUp()).rejects.toThrow(EngineUnavailableError);

    const { enginePool } = pool({ handshakeTimeoutMs: 50 }, { silentHandshake: true });
    await expect(enginePool.warmUp()).rejects.toThrow('The engine did not start');
    await enginePool.stop();
    await expect(enginePool.warmUp()).rejects.toThrow(EngineUnavailableError);
  });

  it('caps the think time at BOT_MAX_MOVETIME_MS', async () => {
    const { enginePool, processes } = pool({ maxMovetimeMs: 1_000 });
    await enginePool.bestMove(request({ movetimeMs: 60_000 }));
    expect(processes[0]!.lastGo).toBe('go movetime 1000');
    await enginePool.stop();
  });

  it('refuses a missing or invalid think time', async () => {
    const { enginePool } = pool();
    await expect(enginePool.bestMove(request({ movetimeMs: 0 }))).rejects.toBeInstanceOf(
      EngineRequestError,
    );
    await expect(enginePool.bestMove(request({ movetimeMs: 1.5 }))).rejects.toBeInstanceOf(
      EngineRequestError,
    );
  });

  it('bot moves go before hints; first come, first served within each', async () => {
    const { enginePool, processes } = pool({}, manual);
    const order: string[] = [];
    const ask = (name: string, priority: 'move' | 'hint') =>
      enginePool.bestMove(request({ priority })).then(() => order.push(name));

    const first = ask('first move', 'move'); // takes the process
    await settle();
    const hint1 = ask('hint 1', 'hint');
    const hint2 = ask('hint 2', 'hint');
    const move2 = ask('move 2', 'move'); // arrives last but is served before both hints
    expect(enginePool.status()).toMatchObject({ busy: 1, queued: 3 });

    for (let i = 0; i < 4; i++) {
      answer(processes[0]!, 'e2e4');
      await settle();
    }
    await Promise.all([first, hint1, hint2, move2]);
    expect(order).toEqual(['first move', 'move 2', 'hint 1', 'hint 2']);
    await enginePool.stop();
  });

  it('reports the wait in the queue as waitedMs', async () => {
    const { enginePool, processes } = pool({}, manual);
    const first = enginePool.bestMove(request());
    await settle();
    const second = enginePool.bestMove(request());
    await new Promise((resolve) => setTimeout(resolve, 30));
    answer(processes[0]!, 'e2e4');
    await first;
    await settle();
    answer(processes[0]!, 'd2d4');
    expect((await second).waitedMs).toBeGreaterThanOrEqual(25);
    await enginePool.stop();
  });

  it('runs searches in parallel up to the pool size', async () => {
    const { enginePool, processes } = pool({ size: 2 }, manual);
    const a = enginePool.bestMove(request());
    const b = enginePool.bestMove(request());
    const c = enginePool.bestMove(request());
    await settle();
    expect(processes).toHaveLength(2);
    expect(enginePool.status()).toMatchObject({ started: 2, busy: 2, queued: 1 });
    answer(processes[0]!, 'e2e4');
    answer(processes[1]!, 'd2d4');
    await settle();
    answer(processes[0]!, 'c2c4');
    await expect(Promise.all([a, b, c])).resolves.toHaveLength(3);
    await enginePool.stop();
  });

  it('an abort while waiting removes the request from the queue', async () => {
    const { enginePool, processes } = pool({}, manual);
    const first = enginePool.bestMove(request());
    await settle();
    const controller = new AbortController();
    const waiting = enginePool.bestMove(request({ signal: controller.signal }));
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(EngineAbortedError);
    expect(enginePool.status().queued).toBe(0);
    answer(processes[0]!, 'e2e4');
    await first;
    await expect(
      enginePool.bestMove(request({ signal: controller.signal })),
    ).rejects.toBeInstanceOf(EngineAbortedError);
    await enginePool.stop();
  });

  it('a bad request fails alone; the process keeps serving', async () => {
    const { enginePool, processes } = pool();
    await enginePool.bestMove(request());
    await expect(enginePool.bestMove(request({ fen: 'not a fen' }))).rejects.toBeInstanceOf(
      EngineRequestError,
    );
    await expect(enginePool.bestMove(request())).resolves.toMatchObject({ uciMove: 'e2e4' });
    expect(processes).toHaveLength(1);
    await enginePool.stop();
  });

  it('evaluate returns only the score', async () => {
    const { enginePool } = pool();
    await expect(enginePool.evaluate(STARTING_FEN, 100, { priority: 'hint' })).resolves.toEqual({
      evalCp: 30,
    });
    await enginePool.stop();
  });

  it('evaluate with a mate score', async () => {
    const { enginePool } = pool(
      {},
      { onGo: (p) => p.send('info depth 3 score mate 2 pv e2e4', 'bestmove e2e4') },
    );
    await expect(enginePool.evaluate(STARTING_FEN, 100)).resolves.toEqual({ mateIn: 2 });
    await enginePool.stop();
  });

  it('keeps timers firing while a search is slow (the event loop never waits on the engine)', async () => {
    const { enginePool, processes } = pool({}, manual);
    const result = enginePool.bestMove(request());
    let ticks = 0;
    const interval = setInterval(() => (ticks += 1), 10);
    await new Promise((resolve) => setTimeout(resolve, 100));
    clearInterval(interval);
    expect(ticks).toBeGreaterThanOrEqual(3); // ~10 expected; Windows timers are coarse
    answer(processes[0]!, 'e2e4');
    await result;
    await enginePool.stop();
  });

  describe('with fake timers', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it('a request still queued after the queue timeout fails with EngineBusyError', async () => {
      const { enginePool, processes } = pool({ queueTimeoutMs: 500 }, manual);
      const first = enginePool.bestMove(request({ movetimeMs: 1_500 }));
      await jest.advanceTimersByTimeAsync(0);
      const second = enginePool.bestMove(request());
      const busy = expect(second).rejects.toBeInstanceOf(EngineBusyError);
      await jest.advanceTimersByTimeAsync(499);
      expect(enginePool.status().queued).toBe(1);
      await jest.advanceTimersByTimeAsync(1);
      await busy;
      expect(enginePool.status().queued).toBe(0);
      answer(processes[0]!, 'e2e4'); // the running search is not affected
      await expect(first).resolves.toMatchObject({ uciMove: 'e2e4' });
      await enginePool.stop();
    });

    it('a request that started before the queue timeout is not timed out by it', async () => {
      const { enginePool, processes } = pool({ queueTimeoutMs: 500 }, manual);
      const first = enginePool.bestMove(request());
      await jest.advanceTimersByTimeAsync(0);
      const second = enginePool.bestMove(request({ movetimeMs: 1_000 }));
      await jest.advanceTimersByTimeAsync(200);
      answer(processes[0]!, 'e2e4');
      await expect(first).resolves.toMatchObject({ uciMove: 'e2e4' });
      await jest.advanceTimersByTimeAsync(600); // past the queue timeout, inside its own deadline
      expect(enginePool.status()).toMatchObject({ busy: 1, queued: 0 });
      answer(processes[0]!, 'd2d4');
      await expect(second).resolves.toMatchObject({ uciMove: 'd2d4' });
      await enginePool.stop();
    });

    it('replaces a dead process on the next request, and reports degraded for a minute', async () => {
      const { enginePool, processes } = pool();
      await enginePool.bestMove(request());
      processes[0]!.crash();
      expect(enginePool.status()).toMatchObject({
        state: 'degraded',
        started: 0,
        restartsLastMinute: 1,
      });
      await expect(enginePool.bestMove(request())).resolves.toMatchObject({ uciMove: 'e2e4' });
      expect(processes).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(60_001);
      expect(enginePool.status()).toMatchObject({
        state: 'ready',
        restartsLastMinute: 0,
        restartsLast24h: 1, // still counted for the admin's live numbers (#95)
      });
      await jest.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(enginePool.status()).toMatchObject({ restartsLast24h: 0 });
      await enginePool.stop();
    });

    it('a crash during a search fails that request; the next one gets a new process', async () => {
      const { enginePool, processes } = pool({}, manual);
      const failing = enginePool.bestMove(request());
      await jest.advanceTimersByTimeAsync(0);
      processes[0]!.crash();
      await expect(failing).rejects.toBeInstanceOf(EngineFailedError);
      const next = enginePool.bestMove(request());
      await jest.advanceTimersByTimeAsync(0);
      answer(processes[1]!, 'g1f3');
      await expect(next).resolves.toMatchObject({ uciMove: 'g1f3' });
      await enginePool.stop();
    });

    it(`more than ${MAX_RESTARTS_PER_MINUTE} restarts in a minute: unavailable, queued requests fail, then it recovers`, async () => {
      // Every process fails its handshake at once (like a missing or broken binary).
      let broken = true;
      const { enginePool, processes } = pool({}, () => (broken ? { silentHandshake: true } : {}));
      const failing = enginePool.bestMove(request());
      const unavailable = expect(failing).rejects.toBeInstanceOf(EngineUnavailableError);
      for (let i = 0; i <= MAX_RESTARTS_PER_MINUTE; i++) {
        await jest.advanceTimersByTimeAsync(0);
        processes.at(-1)!.emit('error', new Error('spawn ENOENT'));
      }
      await unavailable;
      expect(processes).toHaveLength(MAX_RESTARTS_PER_MINUTE + 1); // and no more are started
      expect(enginePool.status()).toMatchObject({
        state: 'unavailable',
        reason: 'too many restarts in the last minute',
      });
      await expect(enginePool.bestMove(request())).rejects.toBeInstanceOf(EngineUnavailableError);
      expect(processes).toHaveLength(MAX_RESTARTS_PER_MINUTE + 1);

      broken = false; // fixed (e.g. reinstalled); a minute later it is tried again
      await jest.advanceTimersByTimeAsync(60_001);
      expect(enginePool.status().state).toBe('ready');
      await expect(enginePool.bestMove(request())).resolves.toMatchObject({ uciMove: 'e2e4' });
      await enginePool.stop();
    });
  });

  describe('unavailable and stopping', () => {
    it('no binary configured: unavailable with the reason, nothing is started', async () => {
      const enginePool = new EnginePool({
        size: 1,
        queueTimeoutMs: 3_000,
        maxMovetimeMs: 1_500,
        hashMb: 16,
        spawn: undefined,
        unavailableReason: 'STOCKFISH_PATH is not set',
      });
      expect(enginePool.status()).toMatchObject({
        state: 'unavailable',
        reason: 'STOCKFISH_PATH is not set',
      });
      await expect(enginePool.bestMove(request())).rejects.toThrow('STOCKFISH_PATH is not set');
      const withoutReason = new EnginePool({
        size: 1,
        queueTimeoutMs: 1,
        maxMovetimeMs: 1,
        hashMb: 1,
        spawn: undefined,
      });
      expect(withoutReason.status().reason).toBe('not configured');
    });

    it('stop: queued requests fail, every process quits, later requests are refused', async () => {
      const { enginePool, processes } = pool({ size: 1 }, manual);
      const running = enginePool.bestMove(request());
      await settle();
      const queued = enginePool.bestMove(request());
      const stopping = enginePool.stop();
      await expect(queued).rejects.toThrow('shutting down');
      await expect(running).rejects.toBeInstanceOf(EngineFailedError); // its process exited on quit
      await stopping;
      expect(processes.every((process) => process.exited)).toBe(true);
      expect(processes[0]!.commands).toContain('quit');
      expect(enginePool.status()).toMatchObject({
        state: 'unavailable',
        reason: 'stopped',
        started: 0,
      });
      await expect(enginePool.bestMove(request())).rejects.toBeInstanceOf(EngineUnavailableError);
      await enginePool.stop(); // twice: nothing happens
    });

    it('stop during a handshake: that process quits too (no orphan)', async () => {
      const { enginePool, processes } = pool({}, { silentHandshake: true });
      const pending = enginePool.bestMove(request()).catch((error: unknown) => error);
      await settle();
      const stopping = enginePool.stop();
      processes[0]!.send('uciok');
      processes[0]!.send('readyok');
      await stopping;
      expect(processes[0]!.exited).toBe(true);
      expect(processes[0]!.commands).toContain('quit');
      expect(await pending).toBeInstanceOf(EngineUnavailableError);
    });
  });
});
