import { type DataSource, type FindOptionsWhere, LessThan, LessThanOrEqual, MoreThanOrEqual, And } from 'typeorm';
import { AuditLog } from './audit-log.entity.js';

export interface AuditFilter {
  actorId?: string;
  action?: string;
  entity?: string;
  entityId?: string;
  from?: Date;
  to?: Date;
}

const BATCH = 1000;
const COLUMNS = [
  'occurredAt',
  'actorType',
  'actorId',
  'action',
  'entity',
  'entityId',
  'changes',
  'details',
  'ip',
  'userAgent',
  'requestId',
  'apiVersion',
  'sessionId',
] as const satisfies (keyof AuditLog)[];

/** Searches the history. Everything in it was already masked when it was written. */
export class AuditReader {
  constructor(private readonly db: DataSource) {}

  /** Newest first, starting below `before`. */
  find(filter: AuditFilter, limit: number, before?: number): Promise<AuditLog[]> {
    const { from, to, ...exact } = filter;
    const where: FindOptionsWhere<AuditLog> = { ...exact };
    if (from && to) where.occurredAt = And(MoreThanOrEqual(from), LessThanOrEqual(to));
    else if (from) where.occurredAt = MoreThanOrEqual(from);
    else if (to) where.occurredAt = LessThanOrEqual(to);
    if (before !== undefined) where.seq = LessThan(before);
    return this.db.getRepository(AuditLog).find({ where, order: { seq: 'DESC' }, take: limit });
  }

  /** Reads in small parts, so an export of millions of entries doesn't fill the memory. */
  async *csv(filter: AuditFilter): AsyncGenerator<string> {
    // The mark at the start tells Excel that the text is UTF-8, so names with ñ are shown correctly.
    yield `\uFEFF${COLUMNS.join(',')}\r\n`;
    let before: number | undefined;
    for (;;) {
      const rows = await this.find(filter, BATCH, before);
      if (rows.length > 0) yield rows.map((row) => `${COLUMNS.map((name) => cell(row[name])).join(',')}\r\n`).join('');
      if (rows.length < BATCH) return;
      before = rows.at(-1)?.seq;
    }
  }
}

/**
 * One value in a CSV file. Spreadsheets run text that starts with one of these signs as a formula, and
 * parts of the history, such as a browser's name, are chosen by strangers. The quote in front stops that.
 */
export function cell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = value instanceof Date ? value.toISOString() : typeof value === 'string' ? value : JSON.stringify(value);
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}
