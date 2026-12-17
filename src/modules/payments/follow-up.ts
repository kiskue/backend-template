import type { Logger } from '../../platform/logging/logger.js';
import type { Providers } from './providers.js';

const AT_ONCE = 10;
/** The most to look at in one run. The rest comes next time. */
export const BATCH = 500;

/**
 * For work that is repeated until it succeeds, such as asking about open payments. Every provider has a line of
 * its own, so one that is down doesn't hold up the others. `find` gives what is due, and first what was tried
 * longest ago: then something that always fails doesn't stand in the way of the rest. Returns how many went well.
 */
export async function forEachProvider<T>(
  { providers, logger }: { providers: Providers; logger: Logger },
  find: (provider: string) => Promise<T[]>,
  work: (item: T) => Promise<unknown>,
): Promise<number> {
  let done = 0;
  for (const { name: provider } of providers.all) {
    const items = await find(provider);
    for (let start = 0; start < items.length; start += AT_ONCE) {
      const results = await Promise.allSettled(items.slice(start, start + AT_ONCE).map(work));
      const failed = results.flatMap((result) => (result.status === 'rejected' ? [result.reason as unknown] : []));
      for (const error of failed) logger.warn({ err: error, provider }, 'Not finished, it will be tried again');
      done += results.length - failed.length;
      // All of them: this provider is down.
      if (failed.length === results.length) break;
    }
  }
  return done;
}
