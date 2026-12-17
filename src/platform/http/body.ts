import type { Request } from 'express';
import { AppError } from '../errors.js';

/** The JSON body. Other types are refused, so a plain HTML form on another website can't send anything. */
export function readJson(req: Request): unknown {
  const hasBody = req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0;
  if (hasBody && !req.is('application/json')) {
    throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the body as application/json');
  }
  return req.body as unknown;
}
