import type { Container } from '../app/container.js';
import type { JobHandler, Schedule } from '../platform/jobs/define.js';
import { accountHandlers } from './accounts.jobs.js';
import { auditSchedules } from './audit.jobs.js';
import { backupSchedules } from './backup.jobs.js';
import { cleanupSchedules } from './cleanup.jobs.js';
import { fileHandlers, fileSchedules } from './files.jobs.js';
import { notificationHandlers } from './notifications.jobs.js';
import { paymentHandlers, paymentSchedules } from './payments.jobs.js';

/** Everything the worker does. Times use APP_TIMEZONE. */
export const HANDLERS: JobHandler<Container>[] = [
  ...accountHandlers,
  ...fileHandlers,
  ...notificationHandlers,
  ...paymentHandlers,
];
export const SCHEDULES: Schedule<Container>[] = [
  ...auditSchedules,
  ...backupSchedules,
  ...cleanupSchedules,
  ...fileSchedules,
  ...paymentSchedules,
];
