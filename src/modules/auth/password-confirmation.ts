import type { DataSource } from 'typeorm';
import { inTransaction } from '../../platform/db/transaction.js';
import { invalidField } from '../../platform/errors.js';
import type { RateLimiter } from '../../platform/security/rate-limiter.js';
import type { AuditService } from '../audit/audit.service.js';
import type { NotificationsService } from '../notifications/notifications.service.js';
import { User } from '../users/user.entity.js';
import { PASSWORD_AGAIN } from './limits.js';
import { verifyPassword } from './passwords.js';

export const notYourPassword = (field: string) => invalidField(field, 'This is not your current password');

export interface PasswordConfirmationParts {
  db: DataSource;
  limiter: RateLimiter;
  audit: AuditService;
  notifications: NotificationsService;
}

/** Asks for the password again before a sensitive change, in case someone else uses an unlocked device. */
export class PasswordConfirmation {
  constructor(private readonly parts: PasswordConfirmationParts) {}

  /** Returns the user as they were when the password was checked, or throws a validation error for `field`. */
  async confirm(userId: string, password: string, field = 'password'): Promise<User> {
    const { db, limiter, audit } = this.parts;
    await limiter.consume(PASSWORD_AGAIN, userId, () => this.warnOwner(userId));
    const user = await db.getRepository(User).findOneByOrFail({ id: userId });
    const correct = user.passwordHash !== null && (await verifyPassword(password, user.passwordHash)).ok;
    if (!correct) {
      await audit.record({ action: 'password.refused', entity: 'users', entityId: userId });
      throw notYourPassword(field);
    }
    await limiter.reset(PASSWORD_AGAIN, userId);
    return user;
  }

  /** Whoever guesses here is already signed in, so the owner should hear about it. */
  private async warnOwner(userId: string): Promise<void> {
    const { db, audit, notifications } = this.parts;
    await inTransaction(db, async (tx) => {
      const user = await tx.findOneByOrFail(User, { id: userId });
      const details = { limit: 'password' };
      await audit.record({ action: 'login.blocked', entity: 'users', entityId: userId, details }, tx);
      await notifications.warn(tx, user, 'wrong-passwords', {});
    });
  }
}
