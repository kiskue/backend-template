import { Column, Entity, JoinColumn, ManyToOne, OneToMany } from 'typeorm';
import { BaseEntity } from '../../platform/db/base-entity.js';
import { DATE_TIME, UUID, wholeNumber } from '../../platform/db/columns.js';
import { Product } from '../products/product.entity.js';
import { User } from '../users/user.entity.js';

export type OrderStatus = 'unpaid' | 'paid' | 'cancelled' | 'refunded';

/** A sample that shows how something gets paid. Copy what you need, see docs/payments.md. */
@Entity('orders')
export class Order extends BaseEntity {
  @Column(UUID)
  userId!: string;

  @ManyToOne(() => User)
  @JoinColumn({ name: 'userId' })
  user?: User;

  @Column({ type: 'varchar', length: 10 })
  status!: OrderStatus;

  @Column({ type: 'bigint', unsigned: true, transformer: wholeNumber })
  total!: number;

  @Column({ type: 'char', length: 3 })
  currency!: string;

  @Column({ ...DATE_TIME, nullable: true })
  paidAt!: Date | null;

  @OneToMany(() => OrderItem, (item) => item.order)
  items?: OrderItem[];
}

@Entity('order_items')
export class OrderItem extends BaseEntity {
  @Column(UUID)
  orderId!: string;

  @ManyToOne(() => Order, (order) => order.items)
  @JoinColumn({ name: 'orderId' })
  order?: Order;

  @Column(UUID)
  productId!: string;

  @ManyToOne(() => Product)
  @JoinColumn({ name: 'productId' })
  product?: Product;

  /** The name and price when it was ordered. A later change of the product must not change the order. */
  @Column({ type: 'varchar', length: 150 })
  name!: string;

  @Column({ type: 'bigint', unsigned: true, transformer: wholeNumber })
  price!: number;

  @Column({ type: 'smallint', unsigned: true })
  quantity!: number;
}
