import { sendEmail } from '../modules/notifications/notifications.service.js';
import { checkPush, sendPush } from '../modules/notifications/push.service.js';
import { handle } from './define.js';

export const notificationHandlers = [
  handle(sendEmail, (email, { notifications }) => notifications.deliver(email)),
  handle(sendPush, (work, { push }) => push.send(work)),
  handle(checkPush, (work, { push }) => push.check(work)),
];
