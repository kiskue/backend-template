import { html } from '../../platform/html.js';
import type { Email } from './mailer.js';

/** What can happen to two-step sign-in. It completes "Two-step sign-in was ...". */
export type MfaChange =
  'turned on' | 'turned off' | 'turned off by an admin' | 'given new recovery codes' | 'used with a recovery code';

/**
 * What each email needs. Never add text that a stranger can choose, such as a name at sign-up: they could
 * use it to send their own message to anyone, from your address.
 */
export interface EmailData {
  'verify-email': { link: string };
  'account-exists': { link: string };
  invitation: { link: string };
  'reset-password': { link: string };
  'account-enabled': { link: string };
  'password-changed': { when: string };
  'new-device': { device: string; when: string };
  'mfa-changed': { change: MfaChange; when: string };
  'wrong-codes': { when: string };
  'wrong-passwords': { when: string };
}

export type EmailName = keyof EmailData;

interface Content {
  subject: string;
  lines: string[];
  button?: { label: string; link: string };
}

const NOT_YOU = 'If this was not you, reset your password now and tell us.';
const IGNORE = 'If you did not ask for this, you can ignore this email.';

const CONTENT: { [Name in EmailName]: (data: EmailData[Name], app: string) => Content } = {
  'verify-email': ({ link }, app) => ({
    subject: `Confirm your email for ${app}`,
    lines: [`Confirm this address to start using ${app}. The link works for 24 hours.`, IGNORE],
    button: { label: 'Confirm email', link },
  }),
  'account-exists': ({ link }, app) => ({
    subject: `You already have a ${app} account`,
    lines: [
      'Someone tried to sign up with this email address, but it already has an account.',
      'If it was you, sign in, or choose a new password if you forgot it.',
      IGNORE,
    ],
    button: { label: 'Choose a new password', link },
  }),
  invitation: ({ link }, app) => ({
    subject: `You are invited to ${app}`,
    lines: [`An account for ${app} was made for you. Choose a password to start. The link works for 7 days.`, IGNORE],
    button: { label: 'Choose a password', link },
  }),
  'reset-password': ({ link }, app) => ({
    subject: `Reset your ${app} password`,
    lines: ['Use this link to choose a new password. It works once, for 30 minutes.', IGNORE],
    button: { label: 'Reset password', link },
  }),
  'account-enabled': ({ link }, app) => ({
    subject: `You can use ${app} again`,
    lines: [
      'Your account was turned on again. Please choose a new password. An old one no longer works.',
      'This link works once, for 30 minutes. After that, use "Forgot password" to get another one.',
    ],
    button: { label: 'Choose a new password', link },
  }),
  'password-changed': ({ when }, app) => ({
    subject: `Your ${app} password was changed`,
    lines: [`Your password was changed on ${when}. All other devices were signed out.`, NOT_YOU],
  }),
  'new-device': ({ device, when }, app) => ({
    subject: `New sign-in to ${app}`,
    lines: [`Someone signed in to your account with ${device} on ${when}.`, NOT_YOU],
  }),
  'mfa-changed': ({ change, when }, app) => ({
    subject: `Two-step sign-in for ${app}: ${change}`,
    lines: [`Two-step sign-in was ${change} for your account on ${when}.`, NOT_YOU],
  }),
  'wrong-codes': ({ when }, app) => ({
    subject: `Someone may know your ${app} password`,
    lines: [
      `On ${when} someone entered your correct password, and then several wrong codes. They did not get in.`,
      'If this was not you, choose a new password now.',
    ],
  }),
  'wrong-passwords': ({ when }, app) => ({
    subject: `Someone may be using your ${app} account`,
    lines: [
      `On ${when} a device that is signed in to your account entered several wrong passwords.`,
      'If this was not you, reset your password now. That signs out every device.',
    ],
  }),
};

export function renderEmail<Name extends EmailName>(name: Name, data: EmailData[Name], app: string): Email {
  const { subject, lines, button } = CONTENT[name](data, app);
  return toEmail(subject, lines, button, app);
}

/** The same content as plain text and as HTML, so every mail program can show it. */
export function toEmail(subject: string, lines: string[], button: Content['button'], app: string): Email {
  const [first = '', ...rest] = lines;
  const text = [first, ...(button ? [`${button.label}: ${button.link}`] : []), ...rest, app].join('\n\n');
  const paragraph = (line: string) => html`<p style="margin:0 0 16px">${line}</p>`;
  const action = button
    ? html`<p style="margin:24px 0">
        <a
          href="${button.link}"
          style="background:#1a56db;color:#fff;padding:12px 20px;border-radius:6px;text-decoration:none;display:inline-block"
          >${button.label}</a
        >
      </p>`
    : '';
  const body = html`<!doctype html>
    <html lang="en">
      <body style="margin:0;padding:24px;background:#f4f5f7;font-family:Arial,sans-serif;font-size:16px;color:#1f2937">
        <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:8px;padding:32px;line-height:1.5">
          ${paragraph(first)}${action}${rest.map(paragraph)}
          <p style="margin:24px 0 0;color:#6b7280;font-size:14px">${app}</p>
        </div>
      </body>
    </html>`;
  return { subject, text, html: body.value };
}
