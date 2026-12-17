import type { IncomingHttpHeaders } from 'node:http';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { hmacHex, randomToken, safeEqual } from '../../platform/crypto.js';
import {
  type Checkout,
  type CheckoutRequest,
  type Lookup,
  type PaymentProvider,
  PaymentRefused,
  type ProviderEvent,
  type ProviderRefund,
  type RefundLookup,
  type RefundRequest,
} from './provider.js';

const WEEK_SECONDS = 7 * 86_400;
/** A copied webhook is of no use after this time. */
const MAX_AGE_SECONDS = 300;

type Saved = Omit<CheckoutRequest, 'expiresAt'> & { expiresAt: string };
type End = { status: 'closed' } | { status: 'paid'; amount: number; currency: string; live: boolean; paidAt: string };

const bodySchema = z.object({ id: z.string(), type: z.string(), reference: z.string() });

/**
 * A payment provider for development and tests, where you click "Pay" instead of paying. It behaves like a
 * real one, so it is also the example for writing an adapter. Production refuses to start with it.
 */
export class FakeProvider implements PaymentProvider {
  readonly name: string = 'fake';
  readonly title: string = 'Test payment';

  constructor(
    private readonly redis: Redis,
    private readonly webhookSecret: Buffer,
    private readonly publicUrl: string,
  ) {}

  async createCheckout(request: CheckoutRequest): Promise<Checkout> {
    const id = `checkout_${randomToken(12)}`;
    const saved: Saved = { ...request, expiresAt: request.expiresAt.toISOString() };
    await this.save(`checkout:${id}`, saved);
    // Asked again with the same reference, it gives the same checkout again.
    const isFirst = await this.saveOnce(`reference:${request.reference}`, id);
    const checkout = await this.findCheckout({ reference: request.reference, id: isFirst ? id : null });
    if (!checkout) throw new Error('The fake provider lost a checkout');
    return checkout;
  }

  async findCheckout({ reference, id }: Lookup): Promise<Checkout | null> {
    const found = id ?? (await this.read<string>(`reference:${reference}`));
    const saved = found && (await this.details(found));
    if (!saved) return null;
    const end = await this.read<End>(`end:${found}`);
    const open = { id: found, url: `${this.publicUrl}/fake-payments/${found}`, live: false };
    const { amount, currency } = saved;
    if (end?.status === 'paid') return { ...open, ...end, paidAt: new Date(end.paidAt) };
    const isOver = end !== null || new Date(saved.expiresAt) < new Date();
    return { ...open, amount, currency, status: isOver ? 'closed' : 'open' };
  }

  details(id: string): Promise<Saved | null> {
    return this.read(`checkout:${id}`);
  }

  async closeCheckout(id: string): Promise<'closed' | 'already-paid'> {
    return (await this.end(id, { status: 'closed' })).status === 'paid' ? 'already-paid' : 'closed';
  }

  /** What happens when a customer pays. Tests use `wrong` to let something else arrive than was asked. */
  async pay(id: string, wrong: Partial<Pick<Checkout, 'amount' | 'currency' | 'live'>> = {}): Promise<boolean> {
    const saved = await this.details(id);
    if (!saved || new Date(saved.expiresAt) < new Date()) return false;
    const { amount, currency } = saved;
    const payment = {
      status: 'paid',
      amount,
      currency,
      live: false,
      paidAt: new Date().toISOString(),
      ...wrong,
    } as const;
    return (await this.end(id, payment)).status === 'paid';
  }

  async refund({ reference, checkoutId, amount }: RefundRequest): Promise<ProviderRefund> {
    const end = await this.read<End>(`end:${checkoutId}`);
    if (end?.status !== 'paid') throw new PaymentRefused('This payment was not paid');
    const id = `refund_${randomToken(12)}`;
    const isFirst = await this.saveOnce(`refund:${reference}`, { id, amount, status: 'done' });
    const key = `refunded:${checkoutId}`;
    if (isFirst && (await this.redis.incrby(`fake-payment:${key}`, amount)) > end.amount) {
      throw new PaymentRefused('This is more than was paid');
    }
    return (await this.findRefund({ reference, id: null, checkoutId })) ?? { id, status: 'failed' };
  }

  async findRefund({ reference }: RefundLookup): Promise<ProviderRefund | null> {
    const refund = await this.read<ProviderRefund>(`refund:${reference}`);
    return refund && { id: refund.id, status: refund.status };
  }

  /** The webhook that this provider sends when something happened. */
  webhook(type: string, reference: string, sentAt = new Date()): { body: Buffer; headers: IncomingHttpHeaders } {
    const body = Buffer.from(JSON.stringify({ id: `event_${randomToken(12)}`, type, reference }));
    const time = Math.floor(sentAt.getTime() / 1000);
    return { body, headers: { 'fake-signature': `t=${time},v1=${this.sign(time, body)}` } };
  }

  readWebhook({ body, headers }: { body: Buffer; headers: IncomingHttpHeaders }): ProviderEvent {
    const [, time = '', signature = ''] = /^t=(\d{10}),v1=(\w+)$/.exec(String(headers['fake-signature'])) ?? [];
    if (!safeEqual(this.sign(Number(time), body), signature)) throw new Error('The signature is wrong');
    if (Math.abs(Date.now() / 1000 - Number(time)) > MAX_AGE_SECONDS) throw new Error('The webhook is too old');
    return bodySchema.parse(JSON.parse(body.toString('utf8')));
  }

  private sign(time: number, body: Buffer): string {
    return hmacHex(this.webhookSecret, Buffer.concat([Buffer.from(`${time}.`), body]));
  }

  /** Paying and closing at the same moment: the first one counts. */
  private async end(id: string, end: End): Promise<End> {
    await this.saveOnce(`end:${id}`, end);
    return (await this.read<End>(`end:${id}`)) ?? end;
  }

  private async save(key: string, value: unknown): Promise<void> {
    await this.redis.set(`fake-payment:${key}`, JSON.stringify(value), 'EX', WEEK_SECONDS);
  }

  private async saveOnce(key: string, value: unknown): Promise<boolean> {
    const answer = await this.redis.set(`fake-payment:${key}`, JSON.stringify(value), 'EX', WEEK_SECONDS, 'NX');
    return answer === 'OK';
  }

  private async read<T>(key: string): Promise<T | null> {
    const text = await this.redis.get(`fake-payment:${key}`);
    return text === null ? null : (JSON.parse(text) as T);
  }
}
