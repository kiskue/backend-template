import { type DestinationStream, type Logger, pino } from 'pino';
import { getContext } from '../context.js';
import { sanitize, scrubText } from './sanitize.js';

export type { Logger } from 'pino';

export interface LoggerOptions {
  name: string;
  level: string;
  /** Added to every line, for example the environment and the released commit. */
  base?: Record<string, string>;
}

/** JSON logs with the request ID and actor on every line, and credentials hidden. */
export function createLogger(options: LoggerOptions, destination?: DestinationStream): Logger {
  return pino(
    {
      name: options.name,
      level: options.level,
      base: options.base ?? {},
      timestamp: () => `,"time":"${new Date().toISOString()}"`,
      mixin() {
        const { requestId, actor } = getContext();
        return { requestId, actor: actor.id ? `${actor.type}:${actor.id}` : actor.type };
      },
      // Errors are already turned into safe plain objects by `sanitize`.
      serializers: { err: (value: unknown) => value },
      formatters: {
        level: (label) => ({ level: label }),
        bindings: (bindings) => sanitize(bindings) as Record<string, unknown>,
        log: (fields) => sanitize(fields) as Record<string, unknown>,
      },
      hooks: {
        logMethod(args, method) {
          const [first, ...rest] = args as unknown[];
          const fields = first instanceof Error ? { err: first } : first;
          // Without a message pino copies the raw text of `err`, so always pass one.
          if (rest.length === 0 && hasError(fields)) rest.push(fields.err.message);
          const safe = [typeof fields === 'string' ? scrubText(fields) : fields, ...rest.map((arg) => sanitize(arg))];
          method.apply(this, safe as Parameters<typeof method>);
        },
      },
    },
    destination ?? pino.destination(1),
  );
}

const hasError = (fields: unknown): fields is { err: Error } =>
  typeof fields === 'object' && fields !== null && 'err' in fields && fields.err instanceof Error;
