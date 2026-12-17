import type { Redis } from 'ioredis';
import type { AppConfig } from '../../platform/config/config.js';
import { unavailable } from '../../platform/errors.js';
import { HOUR, MINUTE } from '../../platform/jobs/define.js';
import type { Logger } from '../../platform/logging/logger.js';
import { sanitize } from '../../platform/logging/sanitize.js';
import type { Mailer } from './mailer.js';
import { toEmail } from './templates.js';

const QUIET_MS = 15 * MINUTE;

/**
 * Tells the people who run the system that something needs attention. It sends the email itself instead
 * of saving a job, because MySQL, Redis or the worker may be exactly what is broken.
 */
export class AlertService {
  /** Used when Redis can't remember which alerts were sent. */
  private readonly sentAt = new Map<string, number>();

  constructor(
    private readonly config: AppConfig,
    private readonly redis: Redis,
    private readonly mailer: Mailer,
    private readonly logger: Logger,
  ) {}

  /**
   * Always logs. Sends at most one email per `kind` in 15 minutes, or in `quietMs`. Never throws. Returns false
   * when nobody could be told.
   */
  async raise(
    kind: string,
    summary: string,
    details: Record<string, unknown> = {},
    quietMs: number = QUIET_MS,
  ): Promise<boolean> {
    this.logger.error({ alert: kind, details }, summary);
    if (!(await this.isFirst(kind, quietMs))) return true;
    const { env, title } = this.config.app;
    const { alertTo } = this.config.mail;
    const quiet = quietMs < HOUR ? `${quietMs / MINUTE} minutes` : `${quietMs / HOUR} hours`;
    const lines = [
      `${summary}.`,
      ...Object.entries(sanitize(details) as Record<string, unknown>).map(([key, value]) => `${key}: ${show(value)}`),
      `Environment: ${env}. Time: ${new Date().toISOString()}. The same alert is not repeated for ${quiet}.`,
    ];
    const email = toEmail(`[${env}] ${title}: ${summary}`, lines, undefined, title);
    const results = await Promise.allSettled(alertTo.map((to) => this.mailer.send(to, email)));
    const failed = results.filter((result) => result.status === 'rejected');
    for (const { reason } of failed) this.logger.error({ err: reason as Error, alert: kind }, 'Alert email not sent');
    if (alertTo.length === 0 || failed.length < results.length) return true;
    await this.forget(kind);
    return false;
  }

  /** For jobs about something that must not get lost. Throws when nobody could be told, so the job runs again. */
  async tell(...alert: Parameters<AlertService['raise']>): Promise<void> {
    if (!(await this.raise(...alert))) throw unavailable('The alert could not be sent');
  }

  private async isFirst(kind: string, quietMs: number): Promise<boolean> {
    try {
      return (await this.redis.set(`alert:${kind}`, '1', 'PX', quietMs, 'NX')) === 'OK';
    } catch {
      const first = Date.now() - (this.sentAt.get(kind) ?? 0) >= quietMs;
      if (first) this.sentAt.set(kind, Date.now());
      return first;
    }
  }

  /** Nobody got it, so the next one must not be held back. */
  private async forget(kind: string): Promise<void> {
    this.sentAt.delete(kind);
    await this.redis.del(`alert:${kind}`).catch(() => undefined);
  }
}

const show = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value));
