// Public surface of the errors module. Import from here, not from individual files:
//   import { NotFoundError, toAppError } from '../lib/errors/index.js';
export { AppError, type AppErrorOptions } from './app-error.js';
export * from './http-errors.js';
export { toAppError, toErrorResponse, type ErrorResponseBody } from './error-response.js';
