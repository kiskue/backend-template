import { Readable } from 'node:stream';
import { z } from 'zod';
import { FILE } from '../../platform/http/route.js';
import { decodeCursor, pageQuery, toPage } from '../../platform/http/validate.js';
import { defineRoute } from '../define-route.js';

const filterQuery = z.strictObject({
  actorId: z.string().max(64).optional().describe('ID of the user, or name of the job'),
  action: z.string().max(60).optional().describe('create, update, delete, or an event such as login.failed'),
  entity: z.string().max(64).optional().describe('Table, such as users'),
  entityId: z.string().max(100).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

const entrySchema = z.object({
  seq: z.int(),
  occurredAt: z.date(),
  actorType: z.string(),
  actorId: z.string().nullable(),
  action: z.string(),
  entity: z.string().nullable(),
  entityId: z.string().nullable(),
  changes: z
    .record(z.string(), z.object({ old: z.unknown().optional(), new: z.unknown().optional() }))
    .nullable()
    .describe('Old and new value per field. Secrets are hidden and personal data is masked'),
  details: z.record(z.string(), z.unknown()).nullable(),
  ip: z.string().nullable(),
  userAgent: z.string().nullable(),
  requestId: z.string(),
  apiVersion: z.string().nullable(),
  sessionId: z.string().nullable(),
});

const tag = 'Audit trail';

export const auditRoutes = [
  defineRoute({
    method: 'get',
    path: '/audit-logs',
    summary: 'Search the audit trail, newest first',
    tag,
    access: { permission: 'audit.read' },
    query: filterQuery.extend(pageQuery.shape),
    response: z.array(entrySchema),
    paged: true,
    async handler({ query: { cursor, limit, ...filter } }, { auditReader }) {
      const before = decodeCursor(cursor, /^\d{1,15}$/);
      const rows = await auditReader.find(filter, limit + 1, before === undefined ? undefined : Number(before));
      return toPage(rows, limit, (row) => String(row.seq));
    },
  }),

  defineRoute({
    method: 'get',
    path: '/audit-logs/export',
    summary: 'Download the audit trail for Excel. This is recorded in the audit trail too',
    tag,
    access: { permission: 'audit.export', recentMfa: true },
    query: filterQuery,
    response: FILE,
    file: 'text/csv',
    async handler({ query }, { audit, auditReader }) {
      await audit.record({ action: 'audit.exported', entity: 'audit_logs', details: { ...query } });
      const today = new Date().toISOString().slice(0, 10);
      return { data: Readable.from(auditReader.csv(query)), fileName: `audit-${today}.csv` };
    },
  }),
];
