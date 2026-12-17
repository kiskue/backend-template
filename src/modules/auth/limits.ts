import type { Limit } from '../../platform/security/rate-limiter.js';

const MINUTES = 60;
const HOURS = 60 * MINUTES;
// Without Redis nobody can count attempts, so these are refused instead of left open.
const refuse = { whenUnavailable: 'refuse' } as const;

/** Wrong passwords and codes for one account from one address. */
export const ACCOUNT_AND_ADDRESS: Limit = { name: 'login-pair', max: 5, windowSeconds: 15 * MINUTES, ...refuse };
/** The same from all addresses together. NIST allows at most 100. */
export const ACCOUNT: Limit = { name: 'login-account', max: 100, windowSeconds: HOURS, ...refuse };
/** Wrong attempts for any account from one address. Generous, because mobile carriers share addresses. */
export const ADDRESS: Limit = { name: 'login-address', max: 100, windowSeconds: 15 * MINUTES, ...refuse };

/** Someone who enters wrong codes already knows the password, so these are strict. */
export const CODES: Limit = { name: 'mfa', max: 5, windowSeconds: 15 * MINUTES, ...refuse };
export const CODES_PER_DAY: Limit = { name: 'mfa-day', max: 20, windowSeconds: 24 * HOURS, ...refuse };
/** Not cleared by a new password, so somebody who can read the emails can't go on guessing after each reset. */
export const CODES_PER_WEEK: Limit = { name: 'mfa-week', max: 60, windowSeconds: 7 * 24 * HOURS, ...refuse };
/** Right passwords count too. Each sign-in is saved, so without a limit one account could fill the database. */
export const SIGN_INS: Limit = { name: 'sign-in', max: 100, windowSeconds: HOURS, ...refuse };
/** Typing the password again before a sensitive change. */
export const PASSWORD_AGAIN: Limit = { name: 'password', max: 5, windowSeconds: 15 * MINUTES, ...refuse };
/** Protects other people's mailboxes. */
export const EMAILS_PER_RECIPIENT: Limit = { name: 'email-to', max: 3, windowSeconds: HOURS, ...refuse };
export const EMAILS_PER_ADDRESS: Limit = { name: 'email-from', max: 30, windowSeconds: HOURS, ...refuse };
export const LINKS_PER_ADDRESS: Limit = { name: 'links', max: 30, windowSeconds: 15 * MINUTES, ...refuse };
