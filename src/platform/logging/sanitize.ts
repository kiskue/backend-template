export const HIDDEN = '[hidden]';

const HIDDEN_KEY =
  /pass(word|wd|phrase)?$|password|pwd|secret|token|authorization|cookie|\botp\b|^pin$|cvv|cvc|card|api[-_]?key|x-api-key|signature|private[-_]?key/i;

const MAX_DEPTH = 6;
const MAX_ITEMS = 100;

/** Removes what may be in ordinary text: keys in a URL, or the address in an answer of the mail server. */
export function scrubText(text: string): string {
  return text
    .replace(/([?&](?:sig|signature|token|code|key|secret)=)[^&\s"'<>]+/gi, `$1${HIDDEN}`)
    .replace(/\b(\w*(?:token|password|passwd|pwd|secret|signature|api[-_]?key)=)[^\s"'<>,;&]+/gi, `$1${HIDDEN}`)
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]+/gi, `$1 ${HIDDEN}`)
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, HIDDEN)
    .replace(/(:\/\/)[^\s/@:]*:[^\s/@]+@/g, `$1${HIDDEN}@`)
    .replace(/(?<![\w.%+-])([\w%+])[\w.%+-]{0,63}(@(?:[\w-]+\.)+[a-z]{2,})/gi, '$1***$2');
}

/** A copy that is safe to log: hidden keys masked at any depth, text scrubbed, size limited. */
export function sanitize(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value;
  if (Buffer.isBuffer(value)) return `[${value.length} bytes]`;
  if (depth >= MAX_DEPTH) return '[too deep]';
  if (value instanceof Error) return sanitizeError(value, depth);
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ITEMS).map((item) => sanitize(item, depth + 1));
    return value.length > MAX_ITEMS ? [...items, `[${value.length - MAX_ITEMS} more]`] : items;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, HIDDEN_KEY.test(key) ? HIDDEN : sanitize(item, depth + 1)]),
  );
}

function sanitizeError(error: Error, depth: number): Record<string, unknown> {
  const { code, status } = error as Error & { code?: unknown; status?: unknown };
  return {
    type: error.name,
    message: scrubText(error.message),
    ...(code === undefined ? {} : { code }),
    ...(status === undefined ? {} : { status }),
    ...(error.stack ? { stack: scrubText(error.stack) } : {}),
    ...(error.cause === undefined ? {} : { cause: sanitize(error.cause, depth + 1) }),
  };
}
