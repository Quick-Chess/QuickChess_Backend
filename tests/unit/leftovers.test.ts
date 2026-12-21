/**
 * Small library and middleware paths not reached by the feature tests (#120): version
 * comparison, error defaults, origins, deep error causes, the error handler's rarer cases, the
 * per-player limit's cleanup, aborted requests and route mistakes.
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import type { NextFunction, Request, Response } from 'express';
import { compareVersions } from '../../src/lib/auth/app-version.js';
import { isAllowedOrigin } from '../../src/lib/auth/allowed-origins.js';
import {
  AppError,
  InternalError,
  ServiceUnavailableError,
  TooManyRequestsError,
} from '../../src/lib/errors/index.js';
import { createConsoleLogger } from '../../src/lib/logger/console-logger.js';
import { setLogListener, type LogEntry } from '../../src/lib/logger/index.js';
import { errorHandler } from '../../src/middlewares/error-handler.js';
import { limitPerPlayer } from '../../src/middlewares/limit-per-player.js';
import { requestLogger } from '../../src/middlewares/request-logger.js';
import { getPlayer, getSessionExpiresAt } from '../../src/middlewares/require-player.js';

afterEach(() => {
  jest.useRealTimers();
  setLogListener(undefined);
});

describe('versions', () => {
  it('missing parts count as 0; numbers, not text, are compared', () => {
    expect(compareVersions('1.2', '1.2.0')).toBe(0);
    expect(compareVersions('1.10.0', '1.9')).toBeGreaterThan(0);
    expect(compareVersions('1', '1.0.1')).toBeLessThan(0);
  });
});

describe('errors', () => {
  it('an AppError without a status or code is a 500 INTERNAL_ERROR, named after its class', () => {
    const error = new AppError('boom');
    expect(error).toMatchObject({ statusCode: 500, code: 'INTERNAL_ERROR', name: 'AppError' });
  });

  it('503 and 429 have their defaults', () => {
    expect(new ServiceUnavailableError()).toMatchObject({
      statusCode: 503,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Service unavailable',
      name: 'ServiceUnavailableError',
    });
    expect(new TooManyRequestsError()).toMatchObject({ statusCode: 429, code: 'RATE_LIMITED' });
  });
});

describe('origins', () => {
  it('an origin that is not a URL ("null" from a file or sandbox) is never allowed', () => {
    expect(isAllowedOrigin('null', 'chess-api.quadtekk.in')).toBe(false);
    expect(isAllowedOrigin('not a url', 'chess-api.quadtekk.in')).toBe(false);
  });
});

describe('logger: deep error causes', () => {
  it('keeps 5 levels of causes and drops what is deeper (or a loop)', () => {
    const entries: LogEntry[] = [];
    const log = createConsoleLogger({ onEntry: (entry) => entries.push(entry) });
    let error = new Error('level 0');
    for (let i = 1; i <= 7; i++) error = new Error(`level ${i}`, { cause: error });
    const looped = new Error('loop');
    (looped as { cause?: unknown }).cause = looped;

    log.error('deep', { err: error });
    log.error('loop', { err: looped });

    const deep = JSON.stringify(entries[0]!.details);
    expect(deep).toContain('level 7');
    expect(deep).toContain('level 2');
    expect(deep).not.toContain('level 1"');
    expect(() => JSON.stringify(entries[1]!.details)).not.toThrow();
  });
});

describe('error handler', () => {
  function fakeResponse(headersSent = false) {
    const res = {
      headersSent,
      locals: {} as Record<string, unknown>,
      end: jest.fn(),
      status: jest.fn((_status: number) => res),
      json: jest.fn((_body: unknown) => res),
    };
    return res;
  }
  const req = { originalUrl: '/x' } as Request;

  it('a client error from Express without a known type → 400 BAD_REQUEST', () => {
    const res = fakeResponse();
    errorHandler(
      { status: 400, expose: true, message: 'odd' },
      req,
      res as unknown as Response,
      (() => {}) as NextFunction,
    );
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.locals.errorCode).toBe('BAD_REQUEST');
  });

  it('the response already started: just ends it (no second body)', () => {
    const res = fakeResponse(true);
    errorHandler(new Error('late'), req, res as unknown as Response, (() => {}) as NextFunction);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(res.json).not.toHaveBeenCalled();
    expect(res.locals.errorCode).toBe('INTERNAL_ERROR');
  });
});

describe('route mistakes', () => {
  it('reading the player on a route without requirePlayer is a 500, not the client’s fault', () => {
    const res = { locals: {} } as Response;
    expect(() => getPlayer(res)).toThrow(InternalError);
    expect(() => getSessionExpiresAt(res)).toThrow(InternalError);
  });
});

describe('per-player limit', () => {
  it('forgets windows that are over, so the memory stays small', () => {
    jest.useFakeTimers({ now: 1_000_000 });
    const middleware = limitPerPlayer({ limit: 1, windowMs: 1000 });
    /** One request; returns the error it was refused with (thrown, as Express 5 expects). */
    const call = (playerId: string): unknown => {
      const res = { locals: { player: { playerId } }, setHeader: jest.fn() };
      try {
        middleware({} as Request, res as unknown as Response, () => {});
        return undefined;
      } catch (error) {
        expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '1');
        return error;
      }
    };
    expect(call('a')).toBeUndefined();
    expect(call('a')).toBeInstanceOf(TooManyRequestsError);

    jest.advanceTimersByTime(1500); // a's window is over; the next request cleans up
    expect(call('b')).toBeUndefined();
    expect(call('a')).toBeUndefined(); // a fresh window
  });
});

describe('request logger', () => {
  it('a request the client gave up on is logged as aborted', () => {
    const logged: LogEntry[] = [];
    setLogListener((entry) => logged.push(entry));
    const res = Object.assign(new EventEmitter(), {
      writableFinished: false,
      statusCode: 200,
      locals: {},
    });
    const req = { method: 'GET', originalUrl: '/games/abc', headers: {}, ip: '1.2.3.4' };
    requestLogger(req as unknown as Request, res as unknown as Response, () => {});
    res.emit('close');
    expect(logged.map((e) => [e.details.level, e.details.message])).toContainEqual([
      'warn',
      'request aborted',
    ]);
  });
});
