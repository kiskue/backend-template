import type { DataSource, EntityManager } from 'typeorm';
import type { EntityClass } from '../../platform/db/policy.js';
import { removeMany } from '../../platform/db/transaction.js';
import { AuditLog } from '../audit/audit-log.entity.js';
import type { AuditService } from '../audit/audit.service.js';
import { RecoveryCode } from '../auth/one-time.entity.js';
import { Session } from '../auth/session.entity.js';
import { MutedCategory, Notification, PushDevice } from '../notifications/notification.entity.js';
import { Payment, Refund } from '../payments/payment.entity.js';
import { UserRole } from '../roles/role.entity.js';
import { User } from './user.entity.js';

/** What one part of the app knows about people. Add yours to `personalData` in `src/app/container.ts`. */
export interface PersonalRecords {
  /** The tables that belong to this part. A test finds tables about people that no part has. */
  tables: EntityClass[];
  /** Everything about this person, in words that they understand. */
  read(userId: string): Promise<unknown>;
  /** Runs when the account is erased. Leave it out for what you must keep, such as payments. */
  erase?(tx: EntityManager, userId: string): Promise<void>;
}

/** Enough for years of normal use. */
const MAX_ACTIVITY = 5000;

/** Gives people a copy of what is stored about them, and removes it when they leave. */
export class PersonalData {
  readonly parts: Record<string, PersonalRecords>;

  constructor(
    db: DataSource,
    private readonly audit: AuditService,
    parts: Record<string, PersonalRecords>,
  ) {
    this.parts = { ...builtIn(db), ...parts };
  }

  async read(userId: string): Promise<Record<string, unknown>> {
    const data: Record<string, unknown> = { createdAt: new Date() };
    for (const [name, part] of Object.entries(this.parts)) data[name] = await part.read(userId);
    await this.audit.record({ action: 'personal-data.exported', entity: 'users', entityId: userId });
    return data;
  }

  async erase(tx: EntityManager, userId: string): Promise<void> {
    for (const part of Object.values(this.parts)) await part.erase?.(tx, userId);
  }
}

const builtIn = ({ manager }: DataSource): Record<string, PersonalRecords> => ({
  account: {
    tables: [User, UserRole, RecoveryCode],
    async read(id) {
      const { email, name, status, createdAt, lastLoginAt, mfaEnabledAt } = await manager.findOneByOrFail(User, { id });
      const links = await manager.find(UserRole, { where: { userId: id }, relations: { role: true } });
      return {
        ...{ id, email, name, status, createdAt, lastLoginAt },
        twoStepSignInSince: mfaEnabledAt,
        recoveryCodesLeft: await manager.countBy(RecoveryCode, { userId: id }),
        roles: links.map(({ role }) => role?.name),
      };
    },
  },
  devices: {
    tables: [Session],
    async read(userId) {
      const sessions = await manager.find(Session, { where: { userId }, order: { id: 'DESC' } });
      return sessions.map(({ client, device, ip, createdAt, rotatedAt, endedAt }) => ({
        ...{ client, device, address: ip, signedInAt: createdAt, lastUsedAt: rotatedAt, signedOutAt: endedAt },
      }));
    },
  },
  notifications: {
    tables: [Notification, PushDevice, MutedCategory],
    async read(userId) {
      const entries = await manager.find(Notification, { where: { userId }, order: { id: 'DESC' } });
      const phones = await manager.findBy(PushDevice, { userId });
      const muted = await manager.findBy(MutedCategory, { userId });
      return {
        // Only in English, because the other languages say the same.
        inbox: entries.map(({ category, texts: { en }, createdAt, readAt }) => ({
          ...{ category, title: en.title, text: en.text, createdAt, readAt },
        })),
        phones: phones.map(({ platform, appVersion, language, createdAt, updatedAt }) => ({
          ...{ platform, appVersion, language, registeredAt: createdAt, updatedAt },
        })),
        switchedOff: muted.map(({ category }) => category),
      };
    },
    async erase(tx, userId) {
      await tx.delete(Notification, { userId });
      await removeMany(tx, PushDevice, { userId });
      await removeMany(tx, MutedCategory, { userId });
    },
  },
  payments: {
    // Refunds name the employee who made them. What the customer got back is in the payment.
    tables: [Payment, Refund],
    async read(userId) {
      const payments = await manager.find(Payment, { where: { userId }, order: { id: 'DESC' } });
      return payments.map(({ id, payableType, payableId, status, amount, currency, createdAt, paidAt, ...rest }) => ({
        ...{ id, paysFor: `${payableType} ${payableId}`, status, amount, currency, createdAt, paidAt },
        refundedAmount: rest.refundedAmount,
      }));
    },
  },
  activity: {
    tables: [],
    // Without the changed values, because an employee also changes records about other people.
    read: (actorId) =>
      manager.find(AuditLog, {
        select: { occurredAt: true, action: true, entity: true, entityId: true, ip: true, userAgent: true },
        where: { actorId },
        order: { seq: 'DESC' },
        take: MAX_ACTIVITY,
      }),
  },
});
