import express, { type Request, Router } from 'express';
import type { PaymentEvents } from '../modules/payments/payment-events.service.js';
import type { SlidesService } from '../modules/slides/slides.service.js';
import { addressKey, type Limit, type RateLimiter } from '../platform/security/rate-limiter.js';

/** A provider sends everything from a few addresses, so this is far more than one shop needs. */
const PER_ADDRESS: Limit = { name: 'webhook', max: 1200, windowSeconds: 60, whenUnavailable: 'allow' };

export interface WebhookDeps {
  limiter: RateLimiter;
  paymentEvents: Pick<PaymentEvents, 'receive'>;
  slides: Pick<SlidesService, 'receive'>;
}

/**
 * Where other systems report that something happened. These addresses are saved at those systems, so they are not
 * part of an API version. There is no login: the signature proves who sent it.
 */
export function webhookRoutes({ limiter, paymentEvents, slides }: WebhookDeps): Router {
  const router = Router();
  router.use(async (req, _res, next) => {
    await limiter.consume(PER_ADDRESS, addressKey(req.ip));
    next();
  });
  // The signature is made over the exact bytes, so the body is not read as JSON here.
  router.use(express.raw({ type: () => true, limit: '1mb' }));
  router.post('/payments/:provider', async (req, res) => {
    await paymentEvents.receive(req.params.provider, { body: bodyOf(req), headers: req.headers });
    res.json(RECEIVED);
  });
  router.post('/doc-render', async (req, res) => {
    await slides.receive(bodyOf(req), req.get('x-signature'));
    res.json(RECEIVED);
  });
  return router;
}

const RECEIVED = { success: true, message: 'Received', data: null };
const bodyOf = (req: Request): Buffer => (Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
