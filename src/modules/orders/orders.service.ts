import { type DataSource, type EntityManager, In, LessThan } from 'typeorm';
import { z } from 'zod';
import { inTransaction, lockById } from '../../platform/db/transaction.js';
import { conflict, invalidField, notFound } from '../../platform/errors.js';
import type { AuthContext } from '../../platform/http/route.js';
import type { Outbox } from '../../platform/jobs/outbox.js';
import { formatMoney, MAX_AMOUNT } from '../../platform/money.js';
import { defineMessage } from '../../platform/realtime/define.js';
import type { Realtime } from '../../platform/realtime/realtime.js';
import type { NotificationsService } from '../notifications/notifications.service.js';
import type { Payable, Price } from '../payments/payable.js';
import { closePayments } from '../payments/payments.service.js';
import { Product } from '../products/product.entity.js';
import type { PersonalRecords } from '../users/personal-data.js';
import { orderPaid, orderPlaced, orderRefunded } from './order-messages.js';
import { Order, OrderItem } from './order.entity.js';

/** Tells the customer's open apps to load this order again. */
export const orderChanged = defineMessage('order.changed', z.strictObject({ id: z.uuid() }));

export class OrdersService implements Payable {
  /** Without `erase`, because tax law says how long orders must be kept. */
  readonly personal: PersonalRecords = {
    tables: [Order],
    read: async (userId) => {
      const orders = await this.db.getRepository(Order).find({ where: { userId }, relations: { items: true } });
      return orders.map(({ id, status, total, currency, createdAt, items = [] }) => ({
        ...{ id, status, total, currency, createdAt },
        items: items.map(({ name, price, quantity }) => ({ name, price, quantity })),
      }));
    },
  };

  constructor(
    private readonly db: DataSource,
    private readonly outbox: Outbox,
    private readonly realtime: Realtime,
    private readonly notifications: NotificationsService,
  ) {}

  /** Newest first. Returns one more than `limit` when there are more. Without `userId`, everyone's. */
  list(filter: { userId?: string; before?: string | undefined; limit: number }): Promise<Order[]> {
    const { userId, before, limit } = filter;
    return this.db.getRepository(Order).find({
      where: {
        ...(userId === undefined ? {} : { userId }),
        ...(before === undefined ? {} : { id: LessThan(before) }),
      },
      relations: { items: true },
      order: { id: 'DESC' },
      take: limit + 1,
    });
  }

  /** Someone else's order is simply not found, so nobody can find out which IDs exist. */
  async getFor(auth: AuthContext, id: string): Promise<Order> {
    const order = await this.db.getRepository(Order).findOne({ where: { id }, relations: { items: true } });
    if (!order || (order.userId !== auth.userId && !auth.permissions.has('orders.read'))) throw notFound('Order');
    return order;
  }

  /** The prices come from the database. An app only says what and how many. */
  create(userId: string, items: { productId: string; quantity: number }[], newId: string): Promise<void> {
    return inTransaction(this.db, async (tx) => {
      // The same request again: the server stopped after saving the order, but before answering.
      if (await tx.existsBy(Order, { id: newId })) return;
      const products = await tx.findBy(Product, { id: In(items.map((item) => item.productId)) });
      const lines = items.map(({ productId, quantity }, index) => {
        const product = products.find((one) => one.id === productId);
        if (!product) throw invalidField(`items.${index}.productId`, 'This product does not exist');
        const { name, price, currency } = product;
        return { item: Object.assign(new OrderItem(), { orderId: newId, productId, name, price, quantity }), currency };
      });
      const currency = lines[0]?.currency ?? '';
      if (lines.some((line) => line.currency !== currency)) {
        throw invalidField('items', 'These products have different currencies. Order them separately');
      }
      const total = lines.reduce((sum, { item }) => sum + item.price * item.quantity, 0);
      if (total === 0) throw invalidField('items', 'There is nothing to pay');
      if (total > MAX_AMOUNT) throw invalidField('items', 'This is too much for one order');
      const order = { id: newId, userId, status: 'unpaid' as const, total, currency, paidAt: null };
      await tx.save(Object.assign(new Order(), order));
      await tx.save(lines.map((line) => line.item));
      await this.tellCustomer(tx, order, orderPlaced);
    });
  }

  async cancel(auth: AuthContext, id: string): Promise<void> {
    await inTransaction(this.db, async (tx) => {
      const order = await lockById(tx, Order, id);
      if (order?.userId !== auth.userId) throw notFound('Order');
      if (order.status === 'cancelled') return;
      if (order.status !== 'unpaid') throw conflict('NOT_CANCELLABLE', 'This order is already paid. Ask for a refund');
      await this.change(tx, order, { status: 'cancelled' });
      await this.outbox.add(tx, closePayments, { type: 'order', id });
    });
  }

  async price(id: string, auth: AuthContext): Promise<Price> {
    const order = await this.db.getRepository(Order).findOneBy({ id, userId: auth.userId });
    if (!order) throw notFound('Order');
    if (order.status !== 'unpaid') throw conflict('NOT_PAYABLE', `This order is ${order.status}`);
    return { amount: order.total, currency: order.currency, description: `Order ${id}` };
  }

  async markPaid(tx: EntityManager, id: string, paid: { amount: number; currency: string }) {
    const order = await lockById(tx, Order, id);
    if (!order || order.status === 'cancelled') return 'not-payable';
    if (order.status !== 'unpaid') return 'already-paid';
    if (order.total !== paid.amount || order.currency !== paid.currency) return 'not-payable';
    await this.change(tx, order, { status: 'paid', paidAt: new Date() });
    await this.tellCustomer(tx, order, orderPaid);
    return 'paid';
  }

  async markRefunded(tx: EntityManager, id: string, { refunded, paid }: { refunded: number; paid: number }) {
    const order = await lockById(tx, Order, id);
    if (order?.status === 'paid' && refunded >= paid) {
      await this.change(tx, order, { status: 'refunded' });
      await this.tellCustomer(tx, order, orderRefunded);
    }
    // A bank refused the refund after all.
    if (order?.status === 'refunded' && refunded < paid) await this.change(tx, order, { status: 'paid' });
  }

  private async change(tx: EntityManager, order: Order, changes: Partial<Order>): Promise<void> {
    await tx.save(Object.assign(order, changes));
    this.realtime.send(tx, [order.userId], orderChanged, { id: order.id });
  }

  /** In the inbox and on the phone. The job is saved with the change, so nobody waits for it here. */
  private tellCustomer(
    tx: EntityManager,
    { id, userId, total, currency }: Pick<Order, 'id' | 'userId' | 'total' | 'currency'>,
    kind: typeof orderPaid,
  ): Promise<void> {
    return this.notifications.tell(tx, userId, kind, { id, total: formatMoney(total, currency) });
  }
}
