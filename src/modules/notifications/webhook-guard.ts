import { badRequest } from '../../platform/errors.js';
import type { Logger } from '../../platform/logging/logger.js';
import type { Limit, RateLimiter } from '../../platform/security/rate-limiter.js';
import type { AlertService } from './alert.service.js';

/** A few can be strangers who try every address. More mean a wrong secret in our settings, or an attack. */
const REFUSED: Limit = { name: 'webhook-refused', max: 4, windowSeconds: 86_400, whenUnavailable: 'allow' };

/** For webhooks whose signature is wrong. */
export class WebhookGuard {
  constructor(
    private readonly limiter: RateLimiter,
    private readonly alerts: AlertService,
    private readonly logger: Logger,
  ) {}

  /** Always throws. The answer doesn't say what was wrong, but the log does. */
  async refuse(sender: string, error: unknown): Promise<never> {
    this.logger.warn({ err: error, sender }, 'Webhook refused');
    await this.limiter.consume(REFUSED, sender, async () => {
      await this.alerts.raise(`webhook.refused:${sender}`, `Webhooks from "${sender}" are refused`, {
        likely: 'The webhook secret in the settings is wrong, or someone is trying to fake messages',
      });
    });
    throw badRequest('WEBHOOK_NOT_VALID', 'The signature is not valid');
  }
}
