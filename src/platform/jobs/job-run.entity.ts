import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { DATE_TIME } from '../db/columns.js';
import { NotAudited } from '../db/policy.js';

/** The record of one run of a scheduled job. */
@Entity('job_runs')
@Index(['name', 'startedAt'])
@Index(['startedAt'])
@NotAudited('It is a history itself')
export class JobRun {
  @PrimaryGeneratedColumn({ type: 'int', unsigned: true })
  id!: number;

  @Column({ type: 'varchar', length: 60 })
  name!: string;

  @Column(DATE_TIME)
  startedAt!: Date;

  @Column(DATE_TIME)
  finishedAt!: Date;

  /** `done` or `failed`. */
  @Column({ type: 'varchar', length: 10 })
  status!: 'done' | 'failed';

  @Column({ type: 'json', nullable: true })
  details!: Record<string, unknown> | null;

  @Column({ type: 'text', nullable: true })
  error!: string | null;
}
