import { randomUUIDv7 } from 'node:crypto';
import { BeforeUpdate, CreateDateColumn, PrimaryColumn, UpdateDateColumn } from 'typeorm';
import { DATE_TIME, NOW, UUID } from './columns.js';

/** Every record has a time-ordered ID and knows when it was created and last changed. */
export abstract class BaseEntity {
  @PrimaryColumn(UUID)
  id: string = randomUUIDv7();

  @CreateDateColumn({ ...DATE_TIME, default: () => NOW })
  createdAt!: Date;

  @UpdateDateColumn({ ...DATE_TIME, default: () => NOW, onUpdate: NOW })
  updatedAt!: Date;

  /**
   * Every change is later than the one before, so an app can ask what changed since its last visit. TypeORM saves
   * whole seconds, and then a change could even look older than the record itself.
   */
  @BeforeUpdate()
  protected markChanged(): void {
    const { updatedAt }: Partial<BaseEntity> = this;
    this.updatedAt = new Date(Math.max(Date.now(), (updatedAt?.getTime() ?? 0) + 1));
  }
}
