import { handleEvent } from '../modules/payments/payment-events.service.js';
import { closePayments, reportProblem } from '../modules/payments/payments.service.js';
import { reportFailedRefund, sendRefund } from '../modules/payments/refunds.service.js';
import { MINUTE } from '../platform/jobs/define.js';
import { handle, schedule } from './define.js';

export const paymentHandlers = [
  handle(handleEvent, ({ id }, { paymentEvents }) => paymentEvents.handle(id)),
  handle(closePayments, ({ type, id }, { payments }) => payments.closeFor(type, id)),
  handle(reportProblem, ({ id }, { payments }) => payments.report(id)),
  handle(sendRefund, ({ id }, { refunds }) => refunds.process(id)),
  handle(reportFailedRefund, ({ id, unsure }, { refunds }) => refunds.report(id, unsure)),
];

export const paymentSchedules = [
  schedule('payments.follow-up', { every: MINUTE }, async ({ paymentEvents, payments }) => ({
    events: await paymentEvents.handleMissed(),
    closed: await payments.closeExpired(),
  })),
  schedule('payments.check', { every: 10 * MINUTE }, async ({ payments, refunds }) => ({
    payments: await payments.checkOpen(),
    closedPayments: await payments.checkClosed(),
    refunds: await refunds.checkPending(),
    stuck: await payments.reportStuck(),
  })),
  schedule('payments.remind', { cron: '0 9 * * *' }, async ({ payments, refunds, paymentEvents }) => ({
    unresolved: await payments.remind(),
    slowRefunds: await refunds.remind(),
    oldEvents: await paymentEvents.removeOld(),
  })),
];
