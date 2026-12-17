import { resetRequested, signUpRequested } from '../modules/auth/account.service.js';
import { handle } from './define.js';

export const accountHandlers = [
  handle(signUpRequested, ({ email }, { accounts }) => accounts.sendSignUpLink(email)),
  handle(resetRequested, ({ email }, { accounts }) => accounts.sendResetLink(email)),
];
