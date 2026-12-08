import { describe, expect, it } from '@jest/globals';
import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  TooManyRequestsError,
  UnauthorizedError,
  ValidationError,
} from '../../../../src/lib/errors/index.js';

describe('error classes', () => {
  it.each([
    [BadRequestError, 400, 'BAD_REQUEST', true],
    [ValidationError, 400, 'VALIDATION_ERROR', true],
    [UnauthorizedError, 401, 'UNAUTHORIZED', true],
    [ForbiddenError, 403, 'FORBIDDEN', true],
    [NotFoundError, 404, 'NOT_FOUND', true],
    [ConflictError, 409, 'CONFLICT', true],
    [TooManyRequestsError, 429, 'TOO_MANY_REQUESTS', true],
    [InternalError, 500, 'INTERNAL_ERROR', false],
  ])('%p → status %i, code %s, operational %p', (ErrorClass, status, code, operational) => {
    const error = new ErrorClass();

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(AppError);
    expect(error.name).toBe(ErrorClass.name);
    expect(error.statusCode).toBe(status);
    expect(error.code).toBe(code);
    expect(error.isOperational).toBe(operational);
    expect(error.message).not.toBe(''); // every class has a default message
  });

  it('allows a more specific code', () => {
    const error = new NotFoundError('Game not found', { code: 'GAME_NOT_FOUND' });

    expect(error.code).toBe('GAME_NOT_FOUND');
    expect(error.message).toBe('Game not found');
  });

  it('keeps the original error as `cause`', () => {
    const original = new Error('connection reset');
    const error = new ConflictError('Could not save', { cause: original });

    expect(error.cause).toBe(original);
  });

  it('ValidationError carries field issues as details', () => {
    const issues = [{ path: 'body.email', message: 'Invalid email' }];

    expect(new ValidationError('Invalid input', issues).details).toEqual(issues);
  });

  it('InternalError cannot be made operational', () => {
    const error = new InternalError('boom', { isOperational: true });

    expect(error.isOperational).toBe(false);
  });
});
