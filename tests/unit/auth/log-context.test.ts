/**
 * better-auth's log arguments → this project's log context (src/auth/log-context.ts, GitHub issue
 * #130, PR #140 review): laid out so the logger's redaction reaches them.
 */
import { describe, expect, it, jest } from '@jest/globals';
import { buildLogContext } from '../../../src/auth/log-context.js';
import { createConsoleLogger } from '../../../src/lib/logger/console-logger.js';

const HASH = '$2b$12$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234';

describe('buildLogContext', () => {
  it('no arguments → no context', () => {
    expect(buildLogContext([])).toBeUndefined();
  });

  it('plain objects are spread to the top level; other values stay in order under args', () => {
    expect(buildLogContext(['first', { userId: 'u1' }, 3, { path: '/x' }])).toEqual({
      userId: 'u1',
      path: '/x',
      args: ['first', 3],
    });
  });

  it('the first Error becomes err, wherever it is; the arguments after it are kept', () => {
    const failure = new Error('database down');
    const second = new Error('second');

    expect(buildLogContext(['while signing in', failure, { userId: 'u1' }, second])).toEqual({
      err: failure,
      userId: 'u1',
      args: ['while signing in', second],
    });
  });

  it('through the logger: a token and a hash in an argument come out redacted', () => {
    const stdout = jest.spyOn(console, 'log').mockImplementation(() => {});
    const context = buildLogContext([
      { accessToken: 'secret-token', password: HASH, userId: 'u1' },
    ]);

    createConsoleLogger({}).info('session created', context);

    const written = stdout.mock.calls[0]?.[0] as string;
    expect(JSON.parse(written)).toMatchObject({
      accessToken: '[redacted]',
      password: '[redacted]',
      userId: 'u1',
    });
    expect(written).not.toContain('secret-token');
    expect(written).not.toContain(HASH);
    stdout.mockRestore();
  });
});
