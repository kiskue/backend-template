import type {
  EntityMetadata,
  EntitySubscriberInterface,
  InsertEvent,
  QueryRunner,
  RemoveEvent,
  SoftRemoveEvent,
  UpdateEvent,
} from 'typeorm';
import { type EntityClass, notAuditedReason } from '../../platform/db/policy.js';
import { writeAudit } from './audit.service.js';
import { describeChanges } from './audit-values.js';

type Values = Record<string, unknown>;

/** Thrown when a change would not leave a complete line in the history. The change doesn't happen. */
export class UnauditedWriteError extends Error {
  readonly code = 'UNAUDITED_WRITE';

  constructor(table: string, advice: string) {
    super(`This change to "${table}" can't be recorded in the audit trail. ${advice}`);
    this.name = 'UnauditedWriteError';
  }
}

/**
 * Records every create, update and delete, in the same transaction as the change itself.
 * Nothing in the modules has to remember to do it.
 */
export class AuditSubscriber implements EntitySubscriberInterface {
  beforeInsert({ metadata, queryRunner }: InsertEvent<Values>): void {
    if (isAudited(metadata)) needTransaction(metadata, queryRunner);
  }

  async afterInsert({ metadata, manager, entity }: InsertEvent<Values>): Promise<void> {
    if (!isAudited(metadata)) return;
    await writeAudit(manager, {
      action: 'create',
      entity: metadata.tableName,
      entityId: idOf(metadata, entity),
      changes: describeChanges(metadata, undefined, entity),
      details: null,
    });
  }

  beforeUpdate({ metadata, queryRunner, databaseEntity }: UpdateEvent<Values>): void {
    if (!isAudited(metadata)) return;
    needTransaction(metadata, queryRunner);
    // TypeORM gives no old record for repository.update() and query builder updates.
    if (!databaseEntity) throw new UnauditedWriteError(metadata.tableName, 'Use save() or updateMany() instead');
  }

  async afterUpdate(event: UpdateEvent<Values>): Promise<void> {
    const { metadata, manager, databaseEntity, entity, updatedColumns, updatedRelations } = event;
    if (!isAudited(metadata)) return;
    const saved = [...updatedColumns, ...updatedRelations.flatMap((relation) => relation.joinColumns)];
    const only = new Set(saved.map((column) => column.propertyName));
    const changes = describeChanges(metadata, databaseEntity, entity, only);
    if (Object.keys(changes).length === 0) return;
    const entityId = idOf(metadata, databaseEntity);
    await writeAudit(manager, { action: 'update', entity: metadata.tableName, entityId, changes, details: null });
  }

  beforeRemove({ metadata, queryRunner, databaseEntity }: RemoveEvent<Values>): void {
    if (!isAudited(metadata)) return;
    needTransaction(metadata, queryRunner);
    if (!databaseEntity) throw new UnauditedWriteError(metadata.tableName, 'Use remove() or removeMany() instead');
  }

  async afterRemove({ metadata, manager, databaseEntity }: RemoveEvent<Values>): Promise<void> {
    if (!isAudited(metadata)) return;
    await writeAudit(manager, {
      action: 'delete',
      entity: metadata.tableName,
      entityId: idOf(metadata, databaseEntity),
      changes: describeChanges(metadata, databaseEntity, undefined),
      details: null,
    });
  }

  beforeSoftRemove({ metadata }: SoftRemoveEvent<Values>): void {
    if (isAudited(metadata)) {
      throw new UnauditedWriteError(
        metadata.tableName,
        'Set a status or date column with save() instead of softDelete()',
      );
    }
  }
}

export const isAudited = (metadata: EntityMetadata): boolean =>
  typeof metadata.target === 'function' && !notAuditedReason(metadata.target as EntityClass);

function needTransaction(metadata: EntityMetadata, queryRunner: QueryRunner): void {
  if (queryRunner.isTransactionActive) return;
  throw new UnauditedWriteError(metadata.tableName, 'Use save(), or run it inside inTransaction()');
}

function idOf(metadata: EntityMetadata, entity: Values | undefined): string | null {
  const ids = metadata.primaryColumns.map((column) => entity?.[column.propertyName] as string | number | undefined);
  return ids.some((id) => id === undefined) ? null : ids.join(':').slice(0, 100);
}
