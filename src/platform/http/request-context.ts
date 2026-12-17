import { randomUUIDv7 } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import { getContext, type RequestContext, runWithContext } from '../context.js';
import type { Logger } from '../logging/logger.js';

/** Gives every request an ID that is returned to the caller and written to logs and audit entries. */
export const requestContext: RequestHandler = (req, res, next) => {
  const context = contextOf(req);
  res.setHeader('X-Request-Id', context.requestId);
  runWithContext(context, next);
};

export function contextOf(req: Request): RequestContext {
  const userAgent = req.get('user-agent')?.slice(0, 255);
  return {
    requestId: randomUUIDv7(),
    actor: { type: 'anonymous', id: null },
    ...(req.ip ? { ip: req.ip } : {}),
    ...(userAgent ? { userAgent } : {}),
  };
}

/** Keeps the names of the parameters. What is in them can be personal, such as the name somebody searched for. */
const withoutValues = (url: string) => url.replace(/\?.*$/s, (query) => query.replace(/=[^&]*/g, '')).slice(0, 500);

/** One line per request. `client` shows which apps still call a deprecated version. */
export function accessLog(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const started = performance.now();
    const context = getContext();
    res.once('close', () => {
      const healthy = req.originalUrl.startsWith('/health') && res.statusCode === 200;
      if (healthy) return;
      const fields = {
        method: req.method,
        path: withoutValues(req.originalUrl),
        status: res.statusCode,
        ms: Math.round(performance.now() - started),
        ip: context.ip,
        client: (req.get('x-client') ?? context.userAgent ?? 'unknown').slice(0, 120),
        ...(context.apiVersion ? { apiVersion: context.apiVersion } : {}),
        ...(res.locals.errorCode ? { code: res.locals.errorCode as string } : {}),
        ...(res.writableFinished ? {} : { cutOff: true }),
      };
      runWithContext(context, () => {
        if (res.locals.deprecatedVersion) logger.warn(fields, 'Request to a deprecated API version');
        else logger.info(fields, 'Request');
      });
    });
    next();
  };
}
