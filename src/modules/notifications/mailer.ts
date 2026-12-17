import { createTransport } from 'nodemailer';
import type { AppConfig } from '../../platform/config/config.js';

export interface Email {
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  send(to: string, email: Email): Promise<void>;
}

/** Sends through the SMTP server in the settings. */
export function createMailer({ mail }: AppConfig): Mailer {
  const transport = createTransport({
    ...(mail.host ? { host: mail.host } : {}),
    port: mail.port,
    secure: mail.port === 465,
    requireTLS: mail.requireTls,
    tls: { minVersion: 'TLSv1.2' },
    ...(mail.user ? { auth: { user: mail.user, pass: mail.password ?? '' } } : {}),
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  });
  return {
    async send(to, email) {
      await transport.sendMail({ from: mail.from, to, ...email });
    },
  };
}
