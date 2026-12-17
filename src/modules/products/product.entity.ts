import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../platform/db/base-entity.js';
import { UUID, wholeNumber } from '../../platform/db/columns.js';
import { StoredFile } from '../files/file.entity.js';

/** A sample. Copy what you need and delete the rest, see docs/adding-a-feature.md. */
@Entity('products')
@Index(['name'])
export class Product extends BaseEntity {
  @Column({ type: 'varchar', length: 150 })
  name!: string;

  /** HTML that was cleaned before it was saved. */
  @Column({ type: 'text' })
  description!: string;

  /** In the smallest unit of the currency: ₱199.50 is 19950. Decimals would cause rounding mistakes. */
  @Column({ type: 'bigint', unsigned: true, transformer: wholeNumber })
  price!: number;

  /** ISO 4217, such as PHP. */
  @Column({ type: 'char', length: 3 })
  currency!: string;

  @Column({ ...UUID, nullable: true, unique: true })
  imageId!: string | null;

  @ManyToOne(() => StoredFile)
  @JoinColumn({ name: 'imageId' })
  image?: StoredFile | null;
}
