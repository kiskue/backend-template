import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../platform/db/base-entity.js';
import { HASH } from '../../platform/db/columns.js';
import { Personal } from '../../platform/db/policy.js';

/**
 * A stored file. The file itself is in the storage, never in the database. A record that has a file points
 * to it with a column and a `@ManyToOne` relation, like `imageId` of a product.
 */
@Entity('files')
@Index(['createdAt'])
export class StoredFile extends BaseEntity {
  /** In the storage: random, and ending in the type, such as `.webp`. */
  @Column({ type: 'varchar', length: 40, charset: 'ascii', collation: 'ascii_bin', unique: true })
  name!: string;

  /** What the sender called it. People put names in there. */
  @Personal()
  @Column({ type: 'varchar', length: 200 })
  originalName!: string;

  @Column({ type: 'int', unsigned: true })
  size!: number;

  /** Only for images. */
  @Column({ type: 'smallint', unsigned: true, nullable: true })
  width!: number | null;

  @Column({ type: 'smallint', unsigned: true, nullable: true })
  height!: number | null;

  /** SHA-256 of what was sent, before it was converted. */
  @Column(HASH)
  fingerprint!: string;
}
