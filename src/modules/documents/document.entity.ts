import { Column, Entity, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../platform/db/base-entity.js';
import { UUID } from '../../platform/db/columns.js';
import { Personal } from '../../platform/db/policy.js';
import { StoredFile } from '../files/file.entity.js';
import { User } from '../users/user.entity.js';

/** A sample: a PDF or PowerPoint file that can be shown as slides. See docs/slides.md. */
@Entity('documents')
export class Document extends BaseEntity {
  @Column(UUID)
  userId!: string;

  @ManyToOne(() => User)
  @JoinColumn({ name: 'userId' })
  user?: User;

  /** People put a lot in a title, such as "Medical certificate of Juan". */
  @Personal()
  @Column({ type: 'varchar', length: 150 })
  title!: string;

  @Column({ ...UUID, unique: true })
  fileId!: string;

  @ManyToOne(() => StoredFile)
  @JoinColumn({ name: 'fileId' })
  file?: StoredFile;
}
