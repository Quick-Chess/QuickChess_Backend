/**
 * Small library and middleware paths not reached by the feature tests (#120): version
 * comparison, error defaults, origins, deep error causes, the error handler's rarer cases,
 * aborted requests and route mistakes. (The request limit's cleanup: middlewares/limit-requests.)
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
import { requestLogger } from '../../src/middlewares/request-logger.js';
import { getPlayer, getSessionUser } from '../../src/middlewares/require-player.js';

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
    expect(() => getSessionUser(res)).toThrow(InternalError);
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
