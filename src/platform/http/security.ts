import cors from 'cors';
import type { Request, RequestHandler } from 'express';
import helmet from 'helmet';
import type { AppConfig } from '../config/config.js';
import { forbidden } from '../errors.js';

/** Requests that only read. Everything else needs protection against other websites. */
export const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The API only returns data, so browsers are told to load and run nothing from it. */
export function apiHeaders(config: AppConfig): RequestHandler {
  return helmet({
    contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    crossOriginResourcePolicy: { policy: 'same-site' },
    referrerPolicy: { policy: 'no-referrer' },
    strictTransportSecurity: config.deployed ? { maxAge: 63_072_000, includeSubDomains: true } : false,
  });
}

/** The API docs page needs its own scripts and styles. */
export const docsHeaders: RequestHandler = helmet.contentSecurityPolicy({
  useDefaults: false,
  directives: {
    defaultSrc: ["'self'"],
    styleSrc: ["'self'", "'unsafe-inline'"],
    imgSrc: ["'self'", 'data:'],
    frameAncestors: ["'none'"],
  },
});

export function allowedOrigins(config: AppConfig): RequestHandler {
  return cors({
    origin: config.app.webOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key', 'X-CSRF-Token', 'X-Client'],
    exposedHeaders: [
      'X-Request-Id',
      'Retry-After',
      'Deprecation',
      'Sunset',
      'Content-Disposition',
      'Idempotent-Replayed',
    ],
    maxAge: 600,
  });
}

/**
 * False when another website makes a browser send this request. Browsers add these headers by themselves.
 * Mobile apps and servers don't send them, so they are not affected.
 */
export function isFromUs(config: AppConfig, req: Request): boolean {
  const origin = req.get('origin');
  if (origin === undefined) return req.get('sec-fetch-site') !== 'cross-site';
  if (origin === new URL(config.app.publicUrl).origin || config.app.webOrigins.includes(origin)) return true;
  // For sockets, React Native sends the address it connects to. For a phone that uses the API on your own
  // PC, that is an address like 192.168.1.5 instead of PUBLIC_URL.
  return !config.deployed && origin === `${req.protocol}://${req.get('host')}`;
}

/** Refuses changes that another website asks a browser to make. */
export function refuseOtherSites(config: AppConfig): RequestHandler {
  return (req, _res, next) => {
    if (!SAFE_METHODS.has(req.method) && !isFromUs(config, req)) {
      throw forbidden('ORIGIN_NOT_ALLOWED', 'Requests from this website are not allowed');
    }
    next();
  };
}
