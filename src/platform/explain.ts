import { ConfigError } from './config/config.js';
import { BackupError } from './db/backup/encrypted-file.js';
import { SchemaError } from './db/schema/error.js';
import { scrubText } from './logging/sanitize.js';

/** Their messages say what is wrong and what to do, and a stack trace would only hide that. */
const CLEAR = [ConfigError, SchemaError, BackupError];

/** What a person sees when a program can't start, or a command fails. Secrets are removed. */
export function explain(error: unknown): string {
  if (!(error instanceof Error)) return scrubText(String(error));
  const isClear = CLEAR.some((type) => error instanceof type) || isUsageError(error);
  return scrubText(isClear ? error.message : (error.stack ?? error.message));
}

/** For example a misspelled option. */
const isUsageError = (error: Error) => String((error as { code?: unknown }).code).startsWith('ERR_PARSE_ARGS');
