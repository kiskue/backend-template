import { z } from 'zod';
import { AppError, type FieldError } from '../errors.js';

/** Checks one part of a request and returns the typed value, or throws `VALIDATION_FAILED`. */
export function parseInput(schema: z.ZodType | undefined, value: unknown): unknown {
  if (!schema) return undefined;
  const result = schema.safeParse(value ?? {}, { reportInput: true });
  if (result.success) return result.data;
  throw new AppError(400, 'VALIDATION_FAILED', 'Some fields are not valid', { fields: toFieldErrors(result.error) });
}

export function toFieldErrors(error: z.ZodError): FieldError[] {
  return error.issues.flatMap((issue): FieldError[] => {
    const path = issue.path.map(String);
    if (issue.code === 'unrecognized_keys') {
      return issue.keys.map((key) => ({ field: [...path, key].join('.'), message: 'This field is not allowed' }));
    }
    const missing = issue.code === 'invalid_type' && issue.input === undefined;
    return [{ field: path.join('.'), message: missing ? 'This field is required' : issue.message }];
  });
}

/** `?cursor=` and `?limit=` for list endpoints. */
export const pageQuery = z.strictObject({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const idParams = z.strictObject({ id: z.uuid() });

export const encodeCursor = (value: string): string => Buffer.from(value, 'utf8').toString('base64url');

/** Reads a cursor made by `encodeCursor`. Anything that doesn't match `pattern` is refused. */
export function decodeCursor(cursor: string | undefined, pattern: RegExp): string | undefined {
  if (cursor === undefined) return undefined;
  const value = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!pattern.test(value))
    throw new AppError(400, 'INVALID_CURSOR', 'This page link is not valid. Start from the first page');
  return value;
}

export const UUID_CURSOR = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Turns `limit + 1` rows into one page plus the cursor for the next one. */
export function toPage<Row>(rows: Row[], limit: number, cursorOf: (row: Row) => string) {
  const data = rows.slice(0, limit);
  const last = data.at(-1);
  return { data, nextCursor: rows.length > limit && last !== undefined ? encodeCursor(cursorOf(last)) : null };
}
