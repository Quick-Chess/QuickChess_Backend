import { describe, expect, it } from '@jest/globals';
import {
  InternalError,
  NotFoundError,
  buildErrorResponse,
  ValidationError,
} from '../../../../src/lib/errors/index.js';

describe('buildErrorResponse', () => {
  it('exposes code, message and details of operational errors', () => {
    const issues = [{ path: 'body.email', message: 'Invalid email' }];

    expect(buildErrorResponse(new ValidationError('Invalid input', issues), 'req-1')).toEqual({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid input',
        details: issues,
        requestId: 'req-1',
      },
    });
  });

  it('omits details and requestId when absent', () => {
    expect(buildErrorResponse(new NotFoundError('Game not found'))).toEqual({
      error: { code: 'NOT_FOUND', message: 'Game not found' },
    });
  });

  it('hides message and details of non-operational errors (no internals leak)', () => {
    const error = new InternalError('SELECT * FROM games failed: password auth', {
      details: { query: 'secret' },
    });

    expect(buildErrorResponse(error, 'req-2')).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error', requestId: 'req-2' },
    });
  });
});
