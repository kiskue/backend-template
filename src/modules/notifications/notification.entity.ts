import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../platform/db/base-entity.js';
import { DATE_TIME, encrypted, HASH, UUID } from '../../platform/db/columns.js';
import { NotAudited, Personal, Secret } from '../../platform/db/policy.js';
import { User } from '../users/user.entity.js';
import type { Category, Language, OptionalCategory } from './define.js';

interface Text {
  title: string;
  text: string;
  /** The short text for the phone, without anything personal. */
  push: string;
}

/** One message in somebody's inbox. */
@Entity('notifications')
@Index(['userId', 'id'])
@Index(['userId', 'readAt'])
@Index(['createdAt'])
@NotAudited('Messages to people. What each one is about has its own entry')
export class Notification extends BaseEntity {
  @Column(UUID)
  userId!: string;

  @ManyToOne(() => User)
  @JoinColumn({ name: 'userId' })
  user?: User;

  @Column({ type: 'varchar', length: 20 })
  category!: Category;

  /** In every language that existed when it was sent, because people can change the language of the app. */
  @Personal()
  @Column({ type: 'json' })
  texts!: { en: Text } & Partial<Record<Language, Text>>;

  /** What a tap opens, and the record to show there. */
  @Column({ type: 'varchar', length: 40 })
  screen!: string;

  @Column({ ...UUID, nullable: true })
  targetId!: string | null;

  @Column({ ...DATE_TIME, nullable: true })
  readAt!: Date | null;
}

/** The app on one phone, and how to reach it. It gets nothing once its session has ended. */
@Entity('push_devices')
@Index(['userId', 'deviceId'], { unique: true })
export class PushDevice extends BaseEntity {
  @Column(UUID)
  userId!: string;

  @ManyToOne(() => User)
  @JoinColumn({ name: 'userId' })
  user?: User;

  /** Not a relation, because old sessions are deleted without looking here. */
  @Column({ ...UUID, unique: true })
  sessionId!: string;

  /** The app makes it once, so the same phone is recognised after another sign-in. */
  @Column(UUID)
  deviceId!: string;

  @Column({ type: 'varchar', length: 7 })
  platform!: 'android' | 'ios';

  @Column({ type: 'varchar', length: 40 })
  appVersion!: string;

  @Column({ type: 'varchar', length: 5 })
  language!: Language;

  /** Whoever has it could show something on this phone. */
  @Secret()
  @Column({ type: 'varchar', length: 1000, transformer: encrypted('push_devices.pushToken') })
  pushToken!: string;

  /** To find a phone by its token, because encrypted values can't be searched. */
  @Secret()
  @Column({ ...HASH, unique: true })
  tokenHash!: string;
}

/** Something that a person doesn't want a push for. It still arrives in the inbox. */
@Entity('muted_categories')
@Index(['userId', 'category'], { unique: true })
export class MutedCategory extends BaseEntity {
  @Column(UUID)
  userId!: string;

  @ManyToOne(() => User)
  @JoinColumn({ name: 'userId' })
  user?: User;

  @Column({ type: 'varchar', length: 20 })
  category!: OptionalCategory;
}
