import type { IncomingHttpHeaders } from 'node:http';
import { And, type DataSource, IsNull, LessThan, MoreThan } from 'typeorm';
import { z } from 'zod';
import { dbErrorCode } from '../../platform/db/data-source.js';
import { inTransaction } from '../../platform/db/transaction.js';
import { DAY, defineJob, MINUTE } from '../../platform/jobs/define.js';
import type { Outbox } from '../../platform/jobs/outbox.js';
import type { Logger } from '../../platform/logging/logger.js';
import type { WebhookGuard } from '../notifications/webhook-guard.js';
import { BATCH, forEachProvider } from './follow-up.js';
import { Payment, PaymentEvent, Refund } from './payment.entity.js';
import type { PaymentsService } from './payments.service.js';
import type { Providers } from './providers.js';
import type { RefundsService } from './refunds.service.js';

export const handleEvent = defineJob('payments.handle-event', z.strictObject({ id: z.uuid() }), { attempts: 5 });

const KEEP_MS = 90 * DAY;
/** After that, the payments themselves are still checked, see PaymentsService. */
const RETRY_MS = 7 * DAY;

const eventSchema = z.object({
  id: z.string().regex(/^[\x21-\x7e]{1,255}$/),
  type: z.string().max(100),
  // Anything else is not ours, for example from another app that uses the same account.
  reference: z.uuid().nullable().catch(null),
});

export interface PaymentEventsParts {
  db: DataSource;
  logger: Logger;
  outbox: Outbox;
  webhooks: WebhookGuard;
  providers: Providers;
  payments: PaymentsService;
  refunds: RefundsService;
}

/**
 * What providers tell us through their webhooks. An event is only saved, so the answer is quick. The worker
 * then asks the provider for the facts. So the worst that a false event could do is make us ask.
 */
export class PaymentEvents {
  constructor(private readonly parts: PaymentEventsParts) {}

  async receive(providerName: string, webhook: { body: Buffer; headers: IncomingHttpHeaders }): Promise<void> {
    const { db, outbox, providers, webhooks } = this.parts;
    const provider = providers.get(providerName);
    let event: z.output<typeof eventSchema>;
    try {
      event = eventSchema.parse(provider.readWebhook(webhook));
    } catch (error) {
      return webhooks.refuse(provider.name, error);
    }
    const { id: eventId, type, reference } = event;
    const saved = Object.assign(new PaymentEvent(), {
      provider: provider.name,
      eventId,
      type,
      reference,
      handledAt: null,
    });
    try {
      await inTransaction(db, async (tx) => {
        await tx.insert(PaymentEvent, saved);
        await outbox.add(tx, handleEvent, { id: saved.id });
      });
    } catch (error) {
      // The same event again. The first one is enough.
      if (dbErrorCode(error) !== 'ER_DUP_ENTRY') throw error;
    }
  }

  async handle(id: string): Promise<void> {
    const { db, payments, refunds, logger } = this.parts;
    const events = db.getRepository(PaymentEvent);
    const event = await events.findOneBy({ id });
    if (!event || event.handledAt) return;
    const { reference } = event;
    if (reference !== null) {
      if (await db.getRepository(Payment).existsBy({ id: reference })) await payments.check(reference);
      else if (await db.getRepository(Refund).existsBy({ id: reference })) await refunds.process(reference);
      else logger.info({ event: event.eventId, reference }, 'This event is about a payment that we do not have');
    }
    await events.update({ id }, { handledAt: new Date() });
  }

  /** Events that were saved but not handled, for example because the provider was down. */
  handleMissed(): Promise<number> {
    const events = this.parts.db.getRepository(PaymentEvent);
    const age = And(LessThan(ago(MINUTE)), MoreThan(ago(RETRY_MS)));
    const missed = (provider: string) =>
      events.find({
        where: { provider, handledAt: IsNull(), createdAt: age },
        select: { id: true },
        order: { updatedAt: 'ASC' },
        take: BATCH,
      });
    return forEachProvider(this.parts, missed, async ({ id }) => {
      // To the back of the line, in case it fails again.
      await events.update({ id }, { updatedAt: new Date() });
      await this.handle(id);
    });
  }

  /** With the ones that were never handled, such as those of a provider that is not used any more. */
  async removeOld(): Promise<number> {
    const { affected } = await this.parts.db.getRepository(PaymentEvent).delete({ createdAt: LessThan(ago(KEEP_MS)) });
    return affected ?? 0;
  }
}

const ago = (ms: number) => new Date(Date.now() - ms);
