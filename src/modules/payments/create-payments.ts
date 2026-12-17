import type { Redis } from 'ioredis';
import { type AppConfig, ConfigError } from '../../platform/config/config.js';
import { deriveKey } from '../../platform/crypto.js';
import type { WebhookGuard } from '../notifications/webhook-guard.js';
import { FakeProvider } from './fake-provider.js';
import { PaymentEvents } from './payment-events.service.js';
import { PaymentsService, type PaymentsParts } from './payments.service.js';
import type { PaymentProvider } from './provider.js';
import { Providers } from './providers.js';
import { RefundsService } from './refunds.service.js';

/** Every payment provider that this project knows. PAYMENT_PROVIDERS switches them on. See docs/payments.md. */
const ADAPTERS: Record<string, (parts: { config: AppConfig; redis: Redis }) => PaymentProvider> = {
  fake: ({ config, redis }) =>
    new FakeProvider(redis, deriveKey(config.secrets.app, 'fake-payments'), config.app.publicUrl),
};

export interface PaymentServices {
  providers: Providers;
  payments: PaymentsService;
  refunds: RefundsService;
  paymentEvents: PaymentEvents;
}

export function createPayments(
  basics: Omit<PaymentsParts, 'providers'> & { redis: Redis; webhooks: WebhookGuard },
  /** Tests bring their own. */
  adapters?: PaymentProvider[],
): PaymentServices {
  const { config } = basics;
  const wanted = config.payments.providers;
  const unknown = wanted.filter(({ name }) => !(name in ADAPTERS)).map(({ name }) => name);
  if (unknown.length > 0) {
    const known = Object.keys(ADAPTERS).join(', ');
    throw new ConfigError([`PAYMENT_PROVIDERS: "${unknown.join(', ')}" is not known here. Known: ${known}`]);
  }
  const retired = new Set(wanted.filter((one) => one.retired).map(({ name }) => name));
  const providers = new Providers(adapters ?? wanted.flatMap(({ name }) => ADAPTERS[name]?.(basics) ?? []), retired);
  const parts = { ...basics, providers };
  const payments = new PaymentsService(parts);
  const refunds = new RefundsService(parts);
  return { providers, payments, refunds, paymentEvents: new PaymentEvents({ ...parts, payments, refunds }) };
}
