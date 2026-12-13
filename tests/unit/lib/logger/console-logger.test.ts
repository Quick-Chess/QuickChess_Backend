import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  createConsoleLogger,
  type ConsoleLoggerOptions,
} from '../../../../src/lib/logger/console-logger.js';
import type { LogEntry } from '../../../../src/lib/logger/types.js';

// Capture what the logger writes instead of printing it.
let stdout: ReturnType<typeof jest.spyOn>;
let stderr: ReturnType<typeof jest.spyOn>;

beforeEach(() => {
  stdout = jest.spyOn(console, 'log').mockImplementation(() => {});
  stderr = jest.spyOn(console, 'error').mockImplementation(() => {});
});

function jsonLogger(options: Partial<ConsoleLoggerOptions> = {}) {
  return createConsoleLogger(options);
}

/** Parse the n-th line written to a spied console method. */
function line(spy: typeof stdout, index = 0): Record<string, unknown> {
  return JSON.parse(spy.mock.calls[index]?.[0] as string) as Record<string, unknown>;
}

describe('createConsoleLogger', () => {
  it('writes JSON lines with level, time, msg and context', () => {
    jsonLogger().info('game created', { gameId: 42 });

    const entry = line(stdout);
    expect(entry).toMatchObject({ level: 'info', msg: 'game created', gameId: 42 });
    expect(new Date(entry.time as string).toString()).not.toBe('Invalid Date');
  });

  it('sends error and fatal to stderr, the rest to stdout', () => {
    const logger = jsonLogger();
    logger.info('a');
    logger.warn('b');
    logger.error('c');
    logger.fatal('d');

    expect(stdout).toHaveBeenCalledTimes(2);
    expect(stderr).toHaveBeenCalledTimes(2);
  });

  it('child loggers add their bindings to every line', () => {
    const child = jsonLogger().child({ module: 'game' }).child({ gameId: 'g1' });
    child.info('move played');

    expect(line(stdout)).toMatchObject({ module: 'game', gameId: 'g1', msg: 'move played' });
  });

  it('merges fields with precedence: contextProvider < bindings < call context', () => {
    const logger = jsonLogger({ contextProvider: () => ({ reqId: 'r1', source: 'provider' }) });
    logger.child({ source: 'binding' }).info('x', { extra: true });
    logger.child({ source: 'binding' }).info('y', { source: 'call' });

    expect(line(stdout, 0)).toMatchObject({ reqId: 'r1', source: 'binding', extra: true });
    expect(line(stdout, 1)).toMatchObject({ reqId: 'r1', source: 'call' });
  });

  it('does not let context overwrite level, time or msg', () => {
    jsonLogger().info('real message', { level: 'fake', msg: 'fake', time: 'fake' });

    expect(line(stdout)).toMatchObject({ level: 'info', msg: 'real message' });
    expect(line(stdout).time).not.toBe('fake');
  });

  it('serializes Error objects (normally they become {})', () => {
    jsonLogger().error('failed', { err: new Error('boom', { cause: 'disk full' }) });

    expect(line(stderr).err).toMatchObject({
      name: 'Error',
      message: 'boom',
      cause: 'disk full',
      stack: expect.stringContaining('Error: boom'),
    });
  });

  it('still logs the message when a field cannot become JSON (e.g. it contains itself)', () => {
    const circular: Record<string, unknown> = { name: 'loop' };
    circular.self = circular;

    jsonLogger().info('circular', { data: circular });

    expect(line(stdout)).toMatchObject({ level: 'info', msg: 'circular' });
    expect(line(stdout).data).toBeUndefined();
  });

  describe('hiding sensitive data', () => {
    // Shaped like a database library's error for a failed query (e.g. Drizzle): the values
    // appear in `params` AND at the end of the message.
    function failedQueryError() {
      return Object.assign(
        new Error(
          'Failed query: insert into "games" values ($1, $2)\nparams: player-1,secret-hash',
        ),
        { query: 'insert into "games" values ($1, $2)', params: ['player-1', 'secret-hash'] },
      );
    }

    it('replaces sensitive fields with "[redacted]"', () => {
      jsonLogger().info('x', { password: 'hunter2', refreshToken: 'abc', gameId: 42 });

      expect(line(stdout)).toMatchObject({
        password: '[redacted]',
        refreshToken: '[redacted]',
        gameId: 42,
      });
    });

    it('keeps the query text of a failed query but hides its values', () => {
      jsonLogger().error('failed', { err: failedQueryError() });

      const output = stderr.mock.calls[0]?.[0] as string;
      expect(output).not.toContain('secret-hash');
      expect(line(stderr).err).toMatchObject({
        message: 'Failed query: insert into "games" values ($1, $2)',
        query: 'insert into "games" values ($1, $2)',
        params: '[redacted]',
      });
    });

    it('also cleans an error hidden inside another error (its cause)', () => {
      jsonLogger().error('failed', { err: new Error('outer', { cause: failedQueryError() }) });

      expect(stderr.mock.calls[0]?.[0] as string).not.toContain('secret-hash');
    });
  });

  // What is handed over for saving: one row of the `logs` table.
  describe('the entry for saving (onEntry)', () => {
    function savingLogger(options: Partial<ConsoleLoggerOptions> = {}) {
      const entries: LogEntry[] = [];
      const logger = jsonLogger({ ...options, onEntry: (entry) => entries.push(entry) });
      return { logger, entries };
    }

    it('is handed over for every level, with the same time as the printed line', () => {
      const { logger, entries } = savingLogger();
      logger.info('a');
      logger.warn('b');
      logger.error('c');
      logger.fatal('d');

      expect(entries.map((entry) => entry.details.level)).toEqual([
        'info',
        'warn',
        'error',
        'fatal',
      ]);
      expect(entries[0]!.loggedAt).toBeInstanceOf(Date);
      expect(entries[0]!.loggedAt.toISOString()).toBe(line(stdout).time);
    });

    it('keeps the time out of the JSON details (it has its own column)', () => {
      const { logger, entries } = savingLogger();
      logger.info('game created', { gameId: 'g1' });

      expect(Object.keys(entries[0]!.details).sort()).toEqual([
        'context',
        'data',
        'level',
        'message',
        'service',
      ]);
    });

    it('puts who and what under context, everything else under data', () => {
      const { logger, entries } = savingLogger({
        contextProvider: () => ({ reqId: 'r1', userId: 'u1', username: 'dan' }),
      });
      logger.child({ service: 'games' }).info('game created', { gameId: 'g1', timeMs: 300_000 });

      expect(entries[0]!.details).toEqual({
        level: 'info',
        service: 'games',
        message: 'game created',
        context: { requestId: 'r1', userId: 'u1', username: 'dan', gameId: 'g1' },
        data: { timeMs: 300_000 },
      });
    });

    it("uses service 'app' and an empty context when nothing is known", () => {
      const { logger, entries } = savingLogger();
      logger.info('server started');

      expect(entries[0]!.details).toMatchObject({ service: 'app', context: {}, data: {} });
    });

    it('hides secrets and expands errors, like the printed line', () => {
      const { logger, entries } = savingLogger();
      logger.error('failed', { password: 'hunter2', err: new Error('boom') });

      expect(entries[0]!.details.data).toMatchObject({
        password: '[redacted]',
        err: { name: 'Error', message: 'boom' },
      });
      expect(JSON.stringify(entries[0])).not.toContain('hunter2');
    });

    it('removes the character \\u0000, which Postgres refuses in JSON', () => {
      const { logger, entries } = savingLogger();
      logger.info('x', { note: 'a\u0000b' });

      expect(entries[0]!.details.data).toEqual({ note: 'ab' });
    });

    it('still hands over the message when a field cannot become JSON', () => {
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      const { logger, entries } = savingLogger({ contextProvider: () => ({ reqId: 'r1' }) });
      logger.info('circular', { loop: circular });

      expect(entries[0]!.details).toEqual({
        level: 'info',
        service: 'app',
        message: 'circular',
        context: {},
        data: {},
      });
    });

    it('a saved entry does not change when the logged object changes afterwards', () => {
      const { logger, entries } = savingLogger();
      const board = { moves: 1 };
      logger.info('x', { board });
      board.moves = 2;

      expect(entries[0]!.details.data).toEqual({ board: { moves: 1 } });
    });
  });
});
