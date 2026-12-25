import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  HANDSHAKE_TIMEOUT_MS,
  KILL_GRACE_MS,
  QUIT_GRACE_MS,
  STOP_GRACE_MS,
  UciEngine,
} from '../../../src/engine/uci-engine.js';
import {
  EngineAbortedError,
  EngineFailedError,
  EngineRequestError,
} from '../../../src/engine/types.js';
import { MAX_LINE_LENGTH } from '../../../src/engine/uci.js';
import {
  FakeEngineProcess,
  STARTING_FEN,
  type FakeProcessOptions,
} from '../../support/fake-engine-process.js';

/** A started engine on a fake process. */
async function startedEngine(options: FakeProcessOptions = {}) {
  const process = new FakeEngineProcess(options);
  const onDead = jest.fn<(reason: string) => void>();
  const engine = new UciEngine(() => process, { hashMb: 16, onDead });
  const info = await engine.start();
  return { engine, process, onDead, info };
}

const search = (extra = {}) => ({ fen: STARTING_FEN, movetimeMs: 300, ...extra });

describe('UciEngine: handshake', () => {
  it('reads the name and Elo range, then sets one thread and the hash size', async () => {
    const { process, info, engine } = await startedEngine();
    expect(info).toEqual({ name: 'Stockfish 17', elo: { min: 1320, max: 3190 } });
    expect(engine.engineInfo).toEqual(info);
    expect(process.commands).toEqual([
      'uci',
      'setoption name Threads value 1',
      'setoption name Hash value 16',
      'isready',
    ]);
    expect(engine.alive && engine.idle).toBe(true);
  });

  it('an engine without UCI_Elo has no Elo range', async () => {
    const process = new FakeEngineProcess({ silentHandshake: true });
    const engine = new UciEngine(() => process, { hashMb: 8 });
    const started = engine.start();
    process.send('id name Tiny', 'uciok');
    process.send('readyok');
    await expect(started).resolves.toEqual({ name: 'Tiny' });
  });

  it('times out, kills the process and reports it dead', async () => {
    jest.useFakeTimers();
    const process = new FakeEngineProcess({ silentHandshake: true });
    const onDead = jest.fn();
    const engine = new UciEngine(() => process, { hashMb: 16, onDead });
    const started = engine.start();
    const failure = expect(started).rejects.toThrow('handshake timed out');
    await jest.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT_MS);
    await failure;
    expect(process.killedWith).toBe('SIGKILL');
    expect(onDead).toHaveBeenCalledWith('handshake timed out');
    expect(engine.alive).toBe(false);
    jest.useRealTimers();
  });

  it('a custom handshake limit is honoured (#155)', async () => {
    jest.useFakeTimers();
    const process = new FakeEngineProcess({ silentHandshake: true });
    const engine = new UciEngine(() => process, { hashMb: 16, handshakeTimeoutMs: 20_000 });
    const started = engine.start();
    const failure = expect(started).rejects.toThrow('handshake timed out');
    await jest.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT_MS); // the default has passed…
    expect(engine.alive).toBe(true); // …but this engine still waits
    await jest.advanceTimersByTimeAsync(20_000 - HANDSHAKE_TIMEOUT_MS);
    await failure;
    expect(process.killedWith).toBe('SIGKILL');
    jest.useRealTimers();
  });

  it('a process that fails to start (e.g. no binary) rejects the handshake', async () => {
    const process = new FakeEngineProcess({ silentHandshake: true });
    const engine = new UciEngine(() => process, { hashMb: 16 });
    const started = engine.start();
    process.emit('error', new Error('spawn ENOENT'));
    await expect(started).rejects.toThrow('process error: spawn ENOENT');
    await expect(engine.start()).rejects.toBeInstanceOf(EngineFailedError);
  });

  it('asks the OS for a lower priority when the process has a pid (and survives if refused)', async () => {
    const { engine } = await startedEngine({ pid: 999_999_999 }); // no such process: setPriority throws
    expect(engine.alive).toBe(true);
  });
});

describe('UciEngine: searching', () => {
  it('returns the legal best move with its line, score and timings', async () => {
    const { engine, process } = await startedEngine();
    const result = await engine.run(search(), 300, 12);
    expect(result).toEqual({
      uciMove: 'e2e4',
      lines: [
        { rank: 1, uciMove: 'e2e4', pv: ['e2e4', 'e7e5'], depth: 10, nodes: 1000, evalCp: 30 },
      ],
      evalCp: 30,
      searchMs: expect.any(Number),
      waitedMs: 12,
    });
    expect(process.lastGo).toBe('go movetime 300');
    expect(engine.idle).toBe(true);
  });

  it('MultiPV: keeps the latest info per line, best first, only as many as asked', async () => {
    const { engine } = await startedEngine({
      onGo: (p) =>
        p.send(
          'info depth 8 multipv 1 score cp 20 pv e2e4',
          'info depth 8 multipv 2 score cp 10 pv d2d4',
          'info depth 9 multipv 2 score cp 15 pv g1f3',
          'info depth 9 multipv 1 score mate 4 pv d2d4 e7e5',
          'info depth 9 multipv 3 score cp 1 pv c2c4',
          'bestmove d2d4',
        ),
    });
    const result = await engine.run(search({ multiPv: 2 }), 300, 0);
    expect(result.uciMove).toBe('d2d4');
    expect(result.mateIn).toBe(4);
    expect(result.evalCp).toBeUndefined();
    expect(result.lines.map((line) => [line.rank, line.uciMove])).toEqual([
      [1, 'd2d4'],
      [2, 'g1f3'],
    ]);
  });

  it('ucinewgame before the first search of each different game, not for the same game', async () => {
    const { engine, process } = await startedEngine();
    const newGames = () => process.commands.filter((command) => command === 'ucinewgame').length;
    await engine.run(search({ gameId: 'AbCd2345' }), 300, 0);
    expect(newGames()).toBe(1);
    const before = process.commands.indexOf('ucinewgame');
    expect(process.commands[before + 1]).toMatch(/^(setoption|position)/); // before the search
    await engine.run(search({ gameId: 'AbCd2345' }), 300, 0);
    await engine.run(search(), 300, 0); // no game named (e.g. an evaluation): no reset
    expect(newGames()).toBe(1);
    await engine.run(search({ gameId: 'EfGh6789' }), 300, 0);
    expect(newGames()).toBe(2);
    await engine.run(search({ gameId: 'AbCd2345' }), 300, 0); // back to the first game
    expect(newGames()).toBe(3);
  });

  it('an illegal answer is a failure, never a move', async () => {
    const { engine } = await startedEngine({ onGo: (p) => p.send('bestmove e2e5') });
    await expect(engine.run(search(), 300, 0)).rejects.toThrow('illegal move: e2e5');
    expect(engine.alive).toBe(true);
  });

  it('"no move" is a failure', async () => {
    const { engine } = await startedEngine({ onGo: (p) => p.send('bestmove (none)') });
    await expect(engine.run(search(), 300, 0)).rejects.toThrow('found no move');
  });

  it('checks the answer against the moves played since the FEN', async () => {
    const { engine } = await startedEngine({ onGo: (p) => p.send('bestmove g1f3') });
    await expect(engine.run(search({ moves: ['e2e4', 'e7e5'] }), 300, 0)).resolves.toMatchObject({
      uciMove: 'g1f3',
    });
  });

  it('an invalid request rejects without writing anything', async () => {
    const { engine, process } = await startedEngine();
    const before = process.commands.length;
    await expect(
      engine.run(search({ fen: `${STARTING_FEN}\nquit` }), 300, 0),
    ).rejects.toBeInstanceOf(EngineRequestError);
    expect(process.commands.length).toBe(before);
    expect(engine.idle).toBe(true);
  });

  it('one search at a time', async () => {
    const { engine } = await startedEngine({ onGo: () => {} });
    void engine.run(search(), 300, 0).catch(() => {});
    await expect(engine.run(search(), 300, 0)).rejects.toThrow('engine is busy');
    engine.kill('test over');
  });

  it('ignores lines that come with no search running', async () => {
    const { engine, process } = await startedEngine();
    process.send('info depth 3 score cp 1 pv e2e4', 'bestmove e2e4');
    expect(engine.alive && engine.idle).toBe(true);
  });
});

describe('UciEngine: deadlines, aborts and failures', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('no answer in time: sends stop, and an answer after stop still counts', async () => {
    const { engine, process } = await startedEngine({ onGo: () => {} });
    const result = engine.run(search(), 300, 0);
    await jest.advanceTimersByTimeAsync(300 + STOP_GRACE_MS - 1);
    expect(process.commands).not.toContain('stop');
    await jest.advanceTimersByTimeAsync(1);
    expect(process.commands.at(-1)).toBe('stop');
    process.send('bestmove d2d4');
    await expect(result).resolves.toMatchObject({ uciMove: 'd2d4' });
    expect(engine.alive).toBe(true);
  });

  it('still silent after stop: kills the process, the search fails and the engine is dead', async () => {
    const { engine, process, onDead } = await startedEngine({ onGo: () => {} });
    const result = engine.run(search(), 300, 0);
    const failure = expect(result).rejects.toThrow(`no answer ${KILL_GRACE_MS} ms after stop`);
    await jest.advanceTimersByTimeAsync(300 + STOP_GRACE_MS + KILL_GRACE_MS);
    await failure;
    expect(process.killedWith).toBe('SIGKILL');
    expect(onDead).toHaveBeenCalledTimes(1);
    expect(engine.alive).toBe(false);
    await expect(engine.run(search(), 300, 0)).rejects.toBeInstanceOf(EngineFailedError);
  });

  it('abort while thinking: sends stop, discards the answer, and the process stays usable', async () => {
    const { engine, process } = await startedEngine({ onGo: () => {} });
    const controller = new AbortController();
    const result = engine.run(search({ signal: controller.signal }), 300, 0);
    controller.abort();
    expect(process.commands.at(-1)).toBe('stop');
    process.send('bestmove e2e4');
    await expect(result).rejects.toBeInstanceOf(EngineAbortedError);
    expect(engine.alive && engine.idle).toBe(true);
    await jest.advanceTimersByTimeAsync(5_000); // its deadline timers were cleared: no stop, no kill
    expect(process.killedWith).toBeUndefined();
  });

  it('already aborted: rejects without searching', async () => {
    const { engine, process } = await startedEngine();
    const controller = new AbortController();
    controller.abort();
    const before = process.commands.length;
    await expect(engine.run(search({ signal: controller.signal }), 300, 0)).rejects.toBeInstanceOf(
      EngineAbortedError,
    );
    expect(process.commands.length).toBe(before);
    expect(engine.idle).toBe(true);
  });

  it('a crash during a search fails it (aborted if the caller had aborted)', async () => {
    const first = await startedEngine({ onGo: () => {} });
    const failed = first.engine.run(search(), 300, 0);
    first.process.crash(139);
    await expect(failed).rejects.toThrow('process exited (code 139, signal null)');
    expect(first.onDead).toHaveBeenCalledTimes(1);

    const second = await startedEngine({ onGo: () => {} });
    const controller = new AbortController();
    const aborted = second.engine.run(search({ signal: controller.signal }), 300, 0);
    controller.abort();
    second.process.crash();
    await expect(aborted).rejects.toBeInstanceOf(EngineAbortedError);
  });

  it('a line that is too long kills the engine', async () => {
    const { engine, onDead } = await startedEngine({
      onGo: (p) => p.send('x'.repeat(MAX_LINE_LENGTH + 10)),
    });
    await expect(engine.run(search(), 300, 0)).rejects.toThrow('output line too long');
    expect(onDead).toHaveBeenCalledWith('output line too long');
  });

  it('a failed write kills the engine', async () => {
    const { engine, process } = await startedEngine();
    process.stdin.write = () => {
      throw new Error('EPIPE');
    };
    await expect(engine.run(search(), 300, 0)).rejects.toThrow(
      'could not write to the engine: EPIPE',
    );
    expect(engine.alive).toBe(false);
  });
});

describe('UciEngine: quitting', () => {
  it('sends quit and resolves once the process has exited', async () => {
    const { engine, process } = await startedEngine();
    await engine.quit();
    expect(process.commands.at(-1)).toBe('quit');
    expect(process.exited).toBe(true);
    await engine.quit(); // already gone: nothing to do
  });

  it('kills a process that ignores quit', async () => {
    jest.useFakeTimers();
    const { engine, process } = await startedEngine({ exitsOnQuit: false });
    const quitting = engine.quit();
    await jest.advanceTimersByTimeAsync(QUIT_GRACE_MS);
    await quitting;
    expect(process.killedWith).toBe('SIGKILL');
    jest.useRealTimers();
  });
});
