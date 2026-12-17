import cookieParser from 'cookie-parser';
import express, { type Express, Router } from 'express';
import swaggerUi from 'swagger-ui-express';
import { appLinkRoutes } from '../api/app-links.routes.js';
import { openFile } from '../api/files.routes.js';
import { fakePaymentRoutes } from '../api/fake-payments.routes.js';
import { type HealthChecks, healthRoutes } from '../api/health.routes.js';
import { type WebhookDeps, webhookRoutes } from '../api/webhooks.routes.js';
import { FakeProvider } from '../modules/payments/fake-provider.js';
import type { Providers } from '../modules/payments/providers.js';
import type { AppConfig } from '../platform/config/config.js';
import { errorHandler, routeNotFound } from '../platform/http/error-handler.js';
import { mountRoutes, type RouteDeps } from '../platform/http/mount.js';
import { buildOpenApi } from '../platform/http/openapi.js';
import { accessLog, requestContext } from '../platform/http/request-context.js';
import { allowedOrigins, apiHeaders, docsHeaders, refuseOtherSites } from '../platform/http/security.js';
import { type ApiVersion, unknownVersion, versionGate } from '../platform/http/versions.js';
import type { Logger } from '../platform/logging/logger.js';
import { DiskStorage } from '../platform/storage/disk-storage.js';
import type { Storage } from '../platform/storage/storage.js';

export interface HttpAppDeps<Services> extends RouteDeps<Services>, WebhookDeps {
  config: AppConfig;
  /** The public keys that other services can check our tokens with. */
  publicKeys: () => object;
  logger: Logger;
  checks: HealthChecks;
  storage: Storage;
  providers: Providers;
  versions: readonly ApiVersion<Services>[];
}

export function createHttpApp<Services>(deps: HttpAppDeps<Services>): Express {
  const { config, logger, storage, versions, paymentEvents } = deps;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.app.trustProxy);
  app.set('etag', false);
  app.set('query parser', 'simple');

  app.use(requestContext, accessLog(logger), apiHeaders(config));
  app.use('/health', healthRoutes(deps.checks, config.app.commit));
  app.get('/.well-known/jwks.json', (_req, res) => {
    // A new key is published 5 minutes before it is used, so nobody may keep an older list for that long.
    res.set('Cache-Control', 'public, max-age=180').json(deps.publicKeys());
  });
  if (storage instanceof DiskStorage) {
    app.get('/files/:name', allowedOrigins(config), openFile(storage, deps.limiter));
  }
  app.use('/webhooks', webhookRoutes(deps));
  for (const provider of deps.providers.all) {
    if (provider instanceof FakeProvider) app.use('/fake-payments', fakePaymentRoutes(provider, paymentEvents));
  }
  app.use(appLinkRoutes(config));
  if (config.app.apiDocs) app.use('/docs', apiDocs(versions, config.app.title));
  app.use('/api', apiRouter(deps));
  app.use(routeNotFound);
  app.use(errorHandler(logger));
  return app;
}

function apiRouter<Services>(deps: HttpAppDeps<Services>): Router {
  const api = Router();
  api.use(allowedOrigins(deps.config), refuseOtherSites(deps.config));
  api.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  api.use(express.json({ limit: '100kb' }), cookieParser());
  for (const version of deps.versions) {
    const router = Router();
    router.use(versionGate(version));
    mountRoutes(router, version.routes, deps);
    router.use(routeNotFound);
    api.use(`/${version.name}`, router);
  }
  api.use(unknownVersion(deps.versions.map((version) => version.name)));
  return api;
}

function apiDocs<Services>(versions: readonly ApiVersion<Services>[], title: string): Router {
  const router = Router();
  for (const version of versions) {
    const swaggerUrl = `/docs/${version.name}.json`;
    router.get(`/${version.name}.json`, (_req, res) => void res.json(buildOpenApi(version, title)));
    router.use(
      `/${version.name}`,
      docsHeaders,
      swaggerUi.serveFiles(undefined, { swaggerUrl }),
      swaggerUi.setup(undefined, { swaggerUrl }),
    );
  }
  return router;
}
