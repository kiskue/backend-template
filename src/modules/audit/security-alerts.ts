import { And, type DataSource, LessThan, Like, MoreThanOrEqual } from 'typeorm';
import type { AlertService } from '../notifications/alert.service.js';
import { Role } from '../roles/role.entity.js';
import { ADMIN } from '../roles/roles.service.js';
import { type AuditEvent } from './audit.service.js';
import { AuditLog } from './audit-log.entity.js';

/** How many in about 5 minutes are unusual. */
const FAILED_LOGINS = 50;
const REFUSED_REQUESTS = 10;
const DAY_MS = 86_400_000;

/**
 * Finds what only shows when you look at many entries of the history together. What is clear from one event,
 * such as a login token that is used twice, raises its alert right there.
 */
export class SecurityAlerts {
  constructor(
    private readonly db: DataSource,
    private readonly alerts: Pick<AlertService, 'tell'>,
  ) {}

  /**
   * Looks at everything since `since`, but at most at one day. Returns where the next check has to start. Throws
   * when an alert can't be sent, so the next check looks at the same entries again.
   */
  async check(since: Date | null, now = new Date()): Promise<Date> {
    // Entries from the last minute may still be in the middle of being saved.
    const to = new Date(now.getTime() - 60_000);
    const from = new Date(Math.max(since?.getTime() ?? to.getTime() - 5 * 60_000, to.getTime() - DAY_MS));
    if (from >= to) return from;
    await this.failedLogins(from, to);
    await this.refusedRequests(from, to);
    await this.newAdmins(from, to);
    return to;
  }

  /** Someone tries many accounts, for example with passwords that leaked from another website. */
  private async failedLogins(from: Date, to: Date): Promise<void> {
    const [failed, people] = await Promise.all([
      this.entries('login.failed', from, to).getCount(),
      this.entries('login.success', from, to)
        .select('COUNT(DISTINCT entry.entityId)', 'count')
        .getRawOne<{ count: string }>(),
    ]);
    // On a busy morning many people mistype their password, but far more of them get in. They count as people,
    // so nobody can hide an attack by signing in to an account of their own again and again.
    const worked = Number(people?.count ?? 0);
    if (failed < FAILED_LOGINS || failed < worked) return;
    const addresses = await this.entries('login.failed', from, to)
      .select('entry.ip', 'ip')
      .addSelect('COUNT(*)', 'times')
      .groupBy('entry.ip')
      .orderBy('times', 'DESC')
      .limit(3)
      .getRawMany<{ ip: string | null; times: string }>();
    await this.alerts.tell('security.failed-logins', 'Many logins fail', {
      failed,
      worked,
      addresses: addresses.map(({ ip, times }) => `${ip ?? 'unknown'} (${times})`),
      next: 'See docs/runbooks/stolen-account.md',
    });
  }

  /** Each route counts once in 15 minutes, so this is somebody who tries many different ones. */
  private async refusedRequests(from: Date, to: Date): Promise<void> {
    const people = await this.entries('access.refused', from, to)
      .select('entry.actorId', 'account')
      .addSelect('COUNT(*)', 'routes')
      .groupBy('entry.actorId')
      .having('routes >= :least', { least: REFUSED_REQUESTS })
      .getRawMany<{ account: string; routes: string }>();
    for (const { account, routes } of people) {
      await this.alerts.tell(`security.refused:${account}`, 'One account tries many things that it may not do', {
        account,
        routes: Number(routes),
        next: 'See docs/runbooks/stolen-account.md',
      });
    }
  }

  private async newAdmins(from: Date, to: Date): Promise<void> {
    const admin = await this.db.getRepository(Role).findOneBy({ name: ADMIN });
    if (!admin) return;
    const entries = await this.db.getRepository(AuditLog).findBy({
      action: 'create',
      entity: 'user_roles',
      entityId: Like(`%${admin.id}%`),
      occurredAt: And(MoreThanOrEqual(from), LessThan(to)),
    });
    for (const { entityId, actorType, actorId } of entries) {
      const account = entityId?.replace(admin.id, '').replace(':', '');
      await this.alerts.tell(`security.new-admin:${account}`, 'Somebody became an administrator', {
        account,
        by: `${actorType} ${actorId ?? ''}`.trim(),
      });
    }
  }

  private entries(action: AuditEvent, from: Date, to: Date) {
    return this.db
      .createQueryBuilder(AuditLog, 'entry')
      .where('entry.action = :action AND entry.occurredAt >= :from AND entry.occurredAt < :to', { action, from, to });
  }
}
