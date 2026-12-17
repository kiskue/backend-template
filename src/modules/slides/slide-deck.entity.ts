import { Column, Entity, Index } from 'typeorm';
import { ClaimableEntity } from '../../platform/db/claim.js';
import { HASH, UUID } from '../../platform/db/columns.js';
import { NotAudited } from '../../platform/db/policy.js';
import type { FileProblem } from './doc-render-client.js';

/**
 * How far the slides of one stored file are. A changed document is a new file, so it gets new slides.
 * There is no relation to `files` on purpose: it would keep the file from being deleted.
 */
@Entity('slide_decks')
@NotAudited('Only says how far the conversion is. The record that has the file is in the audit trail')
@Index(['status'])
export class SlideDeck extends ClaimableEntity {
  @Column({ ...UUID, unique: true })
  fileId!: string;

  /** Who is told when the slides are ready. */
  @Column({ ...UUID, nullable: true })
  userId!: string | null;

  @Column({ type: 'varchar', length: 10 })
  status!: 'waiting' | 'ready' | 'failed';

  /** At Doc Render. The links to the slides are never saved here, because they expire. */
  @Column({ ...HASH, nullable: true, unique: true })
  conversionId!: string | null;

  @Column({ type: 'varchar', length: 30, nullable: true })
  problem!: FileProblem | null;

  /** How often Doc Render could not help. The pauses grow with it. */
  @Column({ type: 'smallint', unsigned: true, default: 0 })
  errors!: number;
}
