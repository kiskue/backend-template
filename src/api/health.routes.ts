import { type Request, Router } from 'express';

/** Each check resolves when the part works and rejects when it doesn't. */
export interface HealthChecks {
  database(): Promise<unknown>;
  redis(): Promise<unknown>;
  /** The build that the worker on this server runs, and any worker. Null when none has reported in the last minute. */
  worker(): Promise<{ here: string | null; any: string | null }>;
}

const LOCAL = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const TIMEOUT_MS = 3000;

/**
 * `/live`: the process runs. `/ready`: it can do its work.
 * With only Redis down it is "degraded" but still 200, because most routes keep working.
 * Details are shown only to callers on the same server, which is where deploys check from.
 */
export function healthRoutes(checks: HealthChecks, commit: string): Router {
  const router = Router();
  router.get('/live', (_req, res) => void res.json({ status: 'ok' }));
  router.get('/ready', async (req, res) => {
    const reading = checks.worker().catch(() => ({ here: null, any: null }));
    const [database, redis] = await Promise.all([works(checks.database()), works(checks.redis())]);
    const worker = await reading;
    const status = !database ? 'unavailable' : redis ? 'ok' : 'degraded';
    const running = { database: label(database), redis: label(redis), worker: label(worker.any !== null) };
    const details = { commit, workerCommit: worker.here, checks: running };
    res.status(database ? 200 : 503).json({ status, ...(isLocal(req) ? details : {}) });
  });
  return router;
}

const label = (ok: boolean) => (ok ? 'ok' : 'down');
const isLocal = (req: Request) => LOCAL.has(req.ip ?? '') && !req.get('x-forwarded-for');

async function works(check: Promise<unknown>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Health check timed out')), TIMEOUT_MS);
  });
  try {
    await Promise.race([check, timeout]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
