import { describe, expect, it } from '@jest/globals';
import {
  InternalError,
  NotFoundError,
  toAppError,
  toErrorResponse,
  ValidationError,
} from '../../../../src/lib/errors/index.js';

describe('toAppError', () => {
  it('returns AppErrors unchanged', () => {
    const error = new NotFoundError();
    expect(toAppError(error)).toBe(error);
  });

  it('wraps unknown errors as a non-operational InternalError, keeping the cause', () => {
    const bug = new TypeError("Cannot read properties of undefined (reading 'id')");
    const wrapped = toAppError(bug);

    expect(wrapped).toBeInstanceOf(InternalError);
    expect(wrapped.isOperational).toBe(false);
    expect(wrapped.cause).toBe(bug);
  });

  it.each([['a string'], [42], [null], [undefined], [{ some: 'object' }]])(
    'handles thrown non-Error values (%p)',
    (thrown) => {
      expect(toAppError(thrown)).toBeInstanceOf(InternalError);
    },
  );
});

describe('toErrorResponse', () => {
  it('exposes code, message and details of operational errors', () => {
    const issues = [{ path: 'body.email', message: 'Invalid email' }];

    expect(toErrorResponse(new ValidationError('Invalid input', issues), 'req-1')).toEqual({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid input',
        details: issues,
        requestId: 'req-1',
      },
    });
  });

  it('omits details and requestId when absent', () => {
    expect(toErrorResponse(new NotFoundError('Game not found'))).toEqual({
      error: { code: 'NOT_FOUND', message: 'Game not found' },
    });
  });

  it('hides message and details of non-operational errors (no internals leak)', () => {
    const error = new InternalError('SELECT * FROM games failed: password auth', {
      details: { query: 'secret' },
    });

    expect(toErrorResponse(error, 'req-2')).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error', requestId: 'req-2' },
    });
  });
});
