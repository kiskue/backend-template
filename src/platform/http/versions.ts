import type { RequestHandler } from 'express';
import { getContext } from '../context.js';
import { AppError } from '../errors.js';
import type { ClientEvent } from '../realtime/define.js';
import type { Route } from './route.js';

export interface ApiVersion<Services = unknown> {
  name: `v${number}`;
  routes: readonly Route<Services>[];
  /** What apps may send over their socket. */
  events?: readonly ClientEvent<Services>[] | undefined;
  /** From this moment answers say the version is deprecated (RFC 9745). */
  deprecatedAt?: Date;
  /** From this moment the version answers 410 (RFC 8594). */
  sunsetAt?: Date;
  /** A page that explains how to move to the next version. */
  guide?: string;
}

type Lifetime = Omit<ApiVersion, 'routes' | 'events'>;

/** Marks the request with its API version, and announces or enforces the end of that version. */
export function versionGate(version: Lifetime, now: () => Date = () => new Date()): RequestHandler {
  const { deprecatedAt, sunsetAt, guide } = version;
  return (_req, res, next) => {
    getContext().apiVersion = version.name;
    if (deprecatedAt) res.setHeader('Deprecation', `@${Math.floor(deprecatedAt.getTime() / 1000)}`);
    if (sunsetAt) res.setHeader('Sunset', sunsetAt.toUTCString());
    if (guide) res.setHeader('Link', `<${guide}>; rel="deprecation"; type="text/html"`);
    res.locals.deprecatedVersion = deprecatedAt !== undefined && deprecatedAt <= now();
    assertSupported(version, now());
    next();
  };
}

export function assertSupported({ name, sunsetAt }: Lifetime, now = new Date()): void {
  if (!sunsetAt || sunsetAt > now) return;
  const message = 'This version of the app is no longer supported. Please update it';
  throw new AppError(410, 'API_VERSION_RETIRED', message, { error: { version: name } });
}

export function unknownVersion(supported: readonly string[]): RequestHandler {
  return () => {
    throw new AppError(404, 'API_VERSION_UNKNOWN', 'Use an API version in the address, for example /api/v1', {
      error: { supported },
    });
  };
}
