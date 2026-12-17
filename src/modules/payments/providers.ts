import { invalidField, notFound, unavailable } from '../../platform/errors.js';
import { type PaymentProvider, PaymentRefused } from './provider.js';

/** An adapter should give up earlier by itself. This is for one that doesn't. */
const CALL_LIMIT_MS = 20_000;

/** The providers that are switched on with PAYMENT_PROVIDERS. */
export class Providers {
  constructor(
    readonly all: readonly PaymentProvider[],
    /** Their old payments can still be checked and refunded, but nobody can choose them any more. */
    private readonly retired: ReadonlySet<string> = new Set(),
  ) {}

  /** What a customer can choose from. */
  offered(): PaymentProvider[] {
    return this.all.filter(({ name }) => !this.retired.has(name));
  }

  /** For a new payment. With one provider, nobody has to choose. */
  choose(name?: string): PaymentProvider {
    const offered = this.offered();
    if (offered.length === 0) throw unavailable('Payments are switched off');
    const chosen = name === undefined && offered.length === 1 ? offered[0] : offered.find((one) => one.name === name);
    if (chosen) return chosen;
    throw invalidField('provider', `Choose one of these: ${offered.map((one) => one.name).join(', ')}`);
  }

  /** For a payment that was made with it, or a webhook that comes from it. */
  get(name: string): PaymentProvider {
    const provider = this.all.find((one) => one.name === name);
    if (!provider) throw notFound('Payment provider');
    return provider;
  }
}

/** Asks how something is doing. Even a "no" says nothing about the money here, so it also becomes a 503. */
export const lookUp = <T>(call: () => Promise<T>): Promise<T> =>
  ask(() =>
    call().catch((error: unknown) => {
      throw new Error('The payment provider could not look it up', { cause: error });
    }),
  );

/** Calls a provider. Everything except a clear "no" becomes a 503, because nobody knows whether it worked. */
export async function ask<T>(call: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('The payment provider took too long')), CALL_LIMIT_MS);
  });
  try {
    return await Promise.race([call(), limit]);
  } catch (error) {
    if (error instanceof PaymentRefused) throw error;
    throw unavailable('The payment provider does not answer right now. Please try again', error);
  } finally {
    clearTimeout(timer);
  }
}
