import { STATUS_CODES } from 'node:http';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { AppError, notFound, unavailable } from '../errors.js';
import type { Logger } from '../logging/logger.js';
import { sendError } from './respond.js';

export const routeNotFound: RequestHandler = () => {
  throw notFound('Endpoint');
};

const DATABASE_DOWN = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ETIMEDOUT',
  'PROTOCOL_CONNECTION_LOST',
  'ER_CON_COUNT_ERROR',
  'ER_SERVER_SHUTDOWN',
]);
/** From mysql2, which gives it no code: every connection is busy, and 1000 others are already waiting. */
const TOO_BUSY = 'Queue limit reached.';

/** Errors thrown by Express' own body parsers. */
const BODY_ERRORS: Record<string, [status: number, code: string, message: string]> = {
  'entity.parse.failed': [400, 'INVALID_JSON', 'The request body is not valid JSON'],
  'entity.too.large': [413, 'BODY_TOO_LARGE', 'The request body is too large'],
  'encoding.unsupported': [415, 'UNSUPPORTED_MEDIA_TYPE', 'This content encoding is not supported'],
  'charset.unsupported': [415, 'UNSUPPORTED_MEDIA_TYPE', 'This character set is not supported'],
  'request.aborted': [400, 'REQUEST_ABORTED', 'The request was cut off'],
  'request.size.invalid': [400, 'REQUEST_ABORTED', 'The request was cut off'],
};

/** Turns anything thrown into a safe answer. Details of unexpected errors only go to the log. */
export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  const { type, code, status, expose } = (error ?? {}) as Record<string, unknown>;
  const known = typeof type === 'string' ? BODY_ERRORS[type] : undefined;
  if (known) return new AppError(...known, { cause: error });
  if (error instanceof URIError) return new AppError(400, 'INVALID_URL', 'The address is not valid', { cause: error });
  if (code === 'ER_DUP_ENTRY') {
    return new AppError(409, 'ALREADY_EXISTS', 'A record with the same value already exists', { cause: error });
  }
  if (code === 'ER_ROW_IS_REFERENCED_2') {
    return new AppError(409, 'STILL_IN_USE', 'Other records still use this, so it can not be deleted', {
      cause: error,
    });
  }
  if (code === 'ER_NO_REFERENCED_ROW_2') {
    return new AppError(409, 'REFERENCE_NOT_FOUND', 'Something this refers to no longer exists', { cause: error });
  }
  if (code === 'ER_LOCK_DEADLOCK' || code === 'ER_LOCK_WAIT_TIMEOUT') {
    return unavailable('Someone else is changing this record. Please try again', error);
  }
  if (typeof code === 'string' && DATABASE_DOWN.has(code)) return unavailable(undefined, error);
  if (error instanceof Error && error.message === TOO_BUSY) return unavailable(undefined, error);
  // How parts of Express say that the caller made a mistake, for example asked for byte 900 of 100.
  if (expose === true && typeof status === 'number' && status < 500) {
    const text = STATUS_CODES[status] ?? 'Bad Request';
    return new AppError(status, text.toUpperCase().replace(/[^A-Z]+/g, '_'), text, { cause: error });
  }
  return new AppError(500, 'INTERNAL_ERROR', 'Something went wrong on our side', { cause: error });
}

export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (thrown: unknown, _req, res, next) => {
    const error = toAppError(thrown);
    res.locals.errorCode = error.code;
    if (error.status >= 500) logger.error({ err: thrown, code: error.code }, 'Request failed');
    if (res.headersSent) {
      // The answer has already started, so the only honest thing left is to cut it off.
      next(thrown);
      return;
    }
    sendError(res, error);
  };
}
