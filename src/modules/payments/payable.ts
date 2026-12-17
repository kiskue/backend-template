import type { EntityManager } from 'typeorm';
import type { AuthContext } from '../../platform/http/route.js';

export interface Price {
  /** In the smallest unit of the currency. */
  amount: number;
  currency: string;
  /** What the customer sees on the provider's page. Nothing personal. */
  description: string;
}

/**
 * Something that can be paid, such as an order. The module that owns it implements this, and src/app/container.ts
 * lists it under `payables`.
 */
export interface Payable {
  /** What has to be paid, from the database. Throws when this person may not pay it, or it needs no payment. */
  price(id: string, auth: AuthContext): Promise<Price>;
  /**
   * The money has arrived. Lock the record, check that it still needs this amount, and mark it as paid. It is
   * all in the same transaction. With another answer than `paid`, the money is reported and can be refunded.
   */
  markPaid(
    tx: EntityManager,
    id: string,
    paid: { amount: number; currency: string },
  ): Promise<'paid' | 'already-paid' | 'not-payable'>;
  /**
   * Money went back to the customer. `refunded` is the total so far. It can become less again, because a bank can
   * still refuse a refund days later.
   */
  markRefunded(tx: EntityManager, id: string, money: { refunded: number; paid: number }): Promise<void>;
}

export type Payables = Readonly<Record<string, Payable>>;
