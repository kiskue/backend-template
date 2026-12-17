import { AuditDigest } from '../modules/audit/audit-digest.entity.js';
import { AuditLog } from '../modules/audit/audit-log.entity.js';
import { OneTimeLink, RecoveryCode } from '../modules/auth/one-time.entity.js';
import { Session } from '../modules/auth/session.entity.js';
import { Document } from '../modules/documents/document.entity.js'; // sample
import { StoredFile } from '../modules/files/file.entity.js';
import { MutedCategory, Notification, PushDevice } from '../modules/notifications/notification.entity.js';
import { Order, OrderItem } from '../modules/orders/order.entity.js'; // sample
import { Payment, PaymentEvent, Refund } from '../modules/payments/payment.entity.js';
import { Product } from '../modules/products/product.entity.js'; // sample
import { Role, RolePermission, UserRole } from '../modules/roles/role.entity.js';
import { SlideDeck } from '../modules/slides/slide-deck.entity.js';
import { User } from '../modules/users/user.entity.js';
import type { EntityClass } from '../platform/db/policy.js';
import { IdempotencyKey } from '../platform/http/idempotency-key.entity.js';
import { JobRun } from '../platform/jobs/job-run.entity.js';
import { OutboxMessage } from '../platform/jobs/outbox-message.entity.js';

/** Every table of the project. `db:sync` compares this list with the database. */
export const ENTITIES: EntityClass[] = [
  User,
  Role,
  RolePermission,
  UserRole,
  Session,
  OneTimeLink,
  RecoveryCode,
  StoredFile,
  SlideDeck,
  Notification,
  PushDevice,
  MutedCategory,
  Payment,
  Refund,
  PaymentEvent,
  Product, // sample
  Order, // sample
  OrderItem, // sample
  Document, // sample
  // New modules go above this line
  AuditLog,
  AuditDigest,
  IdempotencyKey,
  OutboxMessage,
  JobRun,
];
