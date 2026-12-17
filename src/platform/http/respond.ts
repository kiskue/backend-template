import type { Response } from 'express';
import { getContext } from '../context.js';
import type { AppError } from '../errors.js';

export interface SuccessBody {
  success: true;
  message: string;
  data: unknown;
  meta?: { nextCursor: string | null };
}

export interface ErrorBody {
  success: false;
  message: string;
  code: string;
  error: Record<string, unknown>;
  errors?: { field: string; message: string }[];
  requestId: string;
}

export const toErrorBody = (error: AppError): ErrorBody => ({
  success: false,
  message: error.message,
  code: error.code,
  error: error.error,
  ...(error.fields ? { errors: error.fields } : {}),
  requestId: getContext().requestId,
});

export function sendError(res: Response, error: AppError): void {
  // The route may have prepared its answer as a file that browsers keep or download.
  res.removeHeader('Content-Disposition');
  res.set({ 'Cache-Control': 'no-store', ...error.headers });
  res.status(error.status).type('json').json(toErrorBody(error));
}
