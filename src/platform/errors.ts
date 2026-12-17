export interface FieldError {
  field: string;
  message: string;
}

export interface AppErrorOptions {
  /** Extra facts that are safe to show the caller. */
  error?: Record<string, unknown>;
  fields?: FieldError[];
  headers?: Record<string, string>;
  /** The underlying error. Logged, never sent. */
  cause?: unknown;
}

/** An expected failure. `message` and `code` are sent to the caller, so keep them free of internals. */
export class AppError extends Error {
  readonly error: Record<string, unknown>;
  readonly fields: FieldError[] | undefined;
  readonly headers: Record<string, string>;

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    options: AppErrorOptions = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AppError';
    this.error = options.error ?? {};
    this.fields = options.fields;
    this.headers = options.headers ?? {};
  }
}

export const badRequest = (code: string, message: string, options?: AppErrorOptions) =>
  new AppError(400, code, message, options);

export const unauthenticated = (code = 'UNAUTHENTICATED', message = 'Please sign in') =>
  new AppError(401, code, message, { headers: { 'WWW-Authenticate': 'Bearer' } });

/** For a problem with one field that a schema can't find, such as a wrong current password. */
export const invalidField = (field: string, message: string) =>
  new AppError(400, 'VALIDATION_FAILED', 'Some fields are not valid', { fields: [{ field, message }] });

export const forbidden = (code = 'FORBIDDEN', message = 'You are not allowed to do this') =>
  new AppError(403, code, message);

/** Also used when a record exists but belongs to someone else, so callers can't probe for IDs. */
export const notFound = (what = 'Record') => new AppError(404, 'NOT_FOUND', `${what} not found`);

export const conflict = (code: string, message: string, options?: AppErrorOptions) =>
  new AppError(409, code, message, options);

export const unavailable = (message = 'This is temporarily unavailable. Please try again', cause?: unknown) =>
  new AppError(503, 'SERVICE_UNAVAILABLE', message, { headers: { 'Retry-After': '30' }, cause });
