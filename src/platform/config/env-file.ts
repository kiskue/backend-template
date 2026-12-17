import { existsSync } from 'node:fs';

/** Reads .env when there is one. Settings that are already in the environment win. */
export function loadEnvFile(path = '.env'): void {
  if (existsSync(path)) process.loadEnvFile(path);
}
