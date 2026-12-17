import { randomUUIDv7 } from 'node:crypto';
import { hostname, userInfo } from 'node:os';
import { type AppConfig, loadConfig } from '../config/config.js';
import { loadEnvFile } from '../config/env-file.js';
import { runWithContext } from '../context.js';
import { explain } from '../explain.js';

/** Runs a command-line tool. Changes that it makes are recorded with the name of the person who started it. */
export async function runCommand(main: (config: AppConfig) => Promise<number | void>): Promise<void> {
  try {
    loadEnvFile();
    const config = loadConfig(process.env);
    const context = { requestId: randomUUIDv7(), actor: { type: 'system', id: whoAmI() } as const };
    process.exitCode = (await runWithContext(context, () => main(config))) ?? 0;
  } catch (error) {
    console.error(`\n${explain(error)}`);
    process.exitCode = 1;
  }
}

/** Who runs this command, for the record. Deploys pass the name of the person who started them. */
export const whoAmI = (): string => (process.env.DEPLOY_ACTOR ?? `${userInfo().username}@${hostname()}`).slice(0, 64);

export const print = (line: string): void => console.log(line);
