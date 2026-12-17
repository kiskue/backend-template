import type { z } from 'zod';
import type { Logger } from '../logging/logger.js';

/** A kind of background work: its name and the data it needs. */
export interface Job<Payload> {
  name: string;
  schema: z.ZodType<Payload>;
  /** With growing pauses, ten attempts take about seven hours. */
  attempts: number;
  /** How many may run at the same time in one worker. */
  atOnce: number;
}

/** All kinds of jobs share these places in a worker. */
export const PLACES = 10;

/**
 * A job that calls a system which can be slow gets a small `atOnce`, such as 3. Otherwise such jobs take all
 * `PLACES` when it hangs, and then emails and payments wait behind them.
 */
export function defineJob<Schema extends z.ZodType>(
  name: string,
  schema: Schema,
  { attempts = 10, atOnce = PLACES }: { attempts?: number; atOnce?: number } = {},
): Job<z.output<Schema>> {
  return { name, schema: schema as unknown as z.ZodType<z.output<Schema>>, attempts, atOnce };
}

export interface JobContext {
  logger: Logger;
  /** 1 for the first try. */
  attempt: number;
  /** Fires when the worker must stop. A long job should then throw, and it runs again later. */
  signal: AbortSignal;
}

/**
 * What to do for a job. A job can run twice, for example when the server loses power just before it
 * is marked as done, so running it again must be harmless.
 */
export interface JobHandler<Services> {
  job: Job<never>;
  run: (payload: unknown, services: Services, context: JobContext) => Promise<void>;
}

export type When = { every: number } | { cron: string };

/** Work that runs at fixed times. What it returns is kept as the record of that run. */
export interface Schedule<Services> {
  name: string;
  when: When;
  run: (services: Services, context: JobContext) => Promise<Record<string, unknown> | void>;
}

/** Binds the two helpers to the app's services, so handlers are fully typed. */
export function jobFactory<Services>() {
  const handle = <Payload>(
    job: Job<Payload>,
    run: (payload: Payload, services: Services, context: JobContext) => Promise<void>,
  ): JobHandler<Services> => ({ job: job as unknown as Job<never>, run: run as JobHandler<Services>['run'] });
  const schedule = (name: string, when: When, run: Schedule<Services>['run']): Schedule<Services> => ({
    name,
    when,
    run,
  });
  return { handle, schedule };
}

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** 10 seconds, 30 seconds, 90 seconds and so on, up to 2 hours. */
export const growingDelay = (attempt: number): number => Math.min(10 * SECOND * 3 ** (attempt - 1), 120 * MINUTE);
