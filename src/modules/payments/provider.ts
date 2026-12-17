import type { IncomingHttpHeaders } from 'node:http';

export interface CheckoutRequest {
  /**
   * The ID of our payment. Pass it on twice: as your provider's idempotency key, so that asking again can't
   * make a second checkout, and as its reference or metadata, so that the payment can be found by it.
   */
  reference: string;
  amount: number;
  currency: string;
  /** Shown to the customer, such as "Order 0197…". Contains nothing personal. */
  description: string;
  /** Where the provider sends the customer afterwards. Getting there proves nothing. */
  successUrl: string;
  cancelUrl: string;
  /**
   * After this moment it must not be possible to pay any more. If your provider only takes a later end, give it
   * that one. The worker closes the page at this moment anyway.
   */
  expiresAt: Date;
}

export interface Checkout {
  /** The provider's own ID. */
  id: string;
  /** `closed`: it expired, failed or was cancelled, so nobody can pay it any more. */
  status: 'open' | 'paid' | 'closed';
  /** The page where the customer pays. */
  url: string;
  /** Once it is paid, what was really paid. In the smallest unit of the currency. */
  amount: number;
  /** Three capitals, such as PHP. */
  currency: string;
  /** False when it was made with test keys, so no real money moved. */
  live: boolean;
  paidAt?: Date;
}

export interface RefundRequest {
  /** The ID of our refund. Use it like the reference of a checkout. */
  reference: string;
  checkoutId: string;
  amount: number;
  currency: string;
}

export interface ProviderRefund {
  id: string;
  status: 'pending' | 'done' | 'failed';
}

export interface ProviderEvent {
  /** Unique for each event. Providers send the same event more than once. */
  id: string;
  type: string;
  /** The reference of the payment or refund that it is about, or null when it is about something else. */
  reference: string | null;
}

/** What to look up. `id` is null when the provider's answer got lost, so it can only be found by our reference. */
export interface Lookup {
  reference: string;
  id: string | null;
}

/** Most providers can list the refunds of a payment. Then the right one is the one with our reference. */
export interface RefundLookup extends Lookup {
  checkoutId: string;
}

/**
 * The one thing to write for a payment provider. See docs/payments.md.
 *
 * Throw `PaymentRefused` when the provider clearly says no to a new checkout or a refund. Any other error means
 * "nobody knows whether it worked", and is asked again later. Give every call a time limit of at most 15 seconds.
 */
export interface PaymentProvider {
  /** Part of web addresses and of saved payments, so never change it. Small letters and dashes. */
  readonly name: string;
  /** What customers see when they choose how to pay. */
  readonly title: string;
  createCheckout(request: CheckoutRequest): Promise<Checkout>;
  /** Null when there is none. When your provider can't search by reference, also return null without an `id`. */
  findCheckout(lookup: Lookup): Promise<Checkout | null>;
  /**
   * Makes sure that nobody can pay any more. Also fine when it was closed before. Throw an error while a payment
   * is under way, for example when the customer is typing a code of the bank. Then it is tried again later.
   */
  closeCheckout(id: string): Promise<'closed' | 'already-paid'>;
  refund(request: RefundRequest): Promise<ProviderRefund>;
  /** Null when there is none, or when your provider can't find it without an `id`. */
  findRefund(lookup: RefundLookup): Promise<ProviderRefund | null>;
  /** Checks the signature against the body exactly as it arrived, and its age. Throws when anything is wrong. */
  readWebhook(webhook: { body: Buffer; headers: IncomingHttpHeaders }): ProviderEvent;
}

/** The provider said no, so asking again won't help. The customer sees `message`. */
export class PaymentRefused extends Error {
  override readonly name = 'PaymentRefused';
}
