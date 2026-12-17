import type { DataSource, EntityManager } from 'typeorm';
import { getContext } from '../../platform/context.js';
import { sanitize } from '../../platform/logging/sanitize.js';
import { AuditLog } from './audit-log.entity.js';

/** Things worth recording that are not a change to one record. */
export type AuditEvent =
  | 'login.success'
  | 'login.failed'
  | 'login.blocked'
  | 'logout'
  | 'session.reused-token'
  | 'session.ended-all'
  | 'invitation.sent'
  | 'password.changed'
  | 'password.link-sent'
  | 'password.refused'
  | 'mfa.enabled'
  | 'mfa.disabled'
  | 'mfa.failed'
  | 'mfa.recovery-code-used'
  | 'mfa.recovery-codes-replaced'
  | 'access.refused'
  | 'audit.exported'
  | 'audit.verified'
  | 'personal-data.exported'
  | 'upload.virus-found'
  | 'access.reviewed'
  | 'data-key.replaced'
  | 'signing-key.replaced'
  | 'jobs.started-by-hand'
  | 'backup.tested'
  | 'backup.restored'
  | 'viewed';

export interface AuditEntry {
  action: AuditEvent;
  entity?: string;
  entityId?: string;
  details?: Record<string, unknown>;
}

type Row = Omit<AuditLog, 'seq' | 'occurredAt'>;

export class AuditService {
  constructor(private readonly db: DataSource) {}

  /** Records an event. Pass the transaction when it belongs to a change, so both are saved or neither. */
  async record(entry: AuditEntry, tx: EntityManager = this.db.manager): Promise<void> {
    await writeAudit(tx, {
      action: entry.action,
      entity: entry.entity ?? null,
      entityId: entry.entityId ?? null,
      changes: null,
      details: entry.details ? (sanitize(entry.details) as Record<string, unknown>) : null,
    });
  }
}

/** Adds one line to the history, with who, where and which request taken from the context. */
export async function writeAudit(
  tx: EntityManager,
  what: Pick<Row, 'action' | 'entity' | 'entityId' | 'changes' | 'details'>,
): Promise<void> {
  const { actor, requestId, ip, userAgent, apiVersion, sessionId } = getContext();
  const row: Row = {
    ...what,
    actorType: actor.type,
    actorId: actor.id,
    requestId,
    ip: ip ?? null,
    userAgent: userAgent ?? null,
    apiVersion: apiVersion ?? null,
    sessionId: sessionId ?? null,
  };
  // `updateEntity(false)` saves reading the row back.
  await tx
    .createQueryBuilder()
    .insert()
    .into(AuditLog)
    .values(row as object)
    .updateEntity(false)
    .callListeners(false)
    .execute();
}
