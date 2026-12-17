import { Router } from 'express';
import type { AppConfig } from '../platform/config/config.js';
import { html } from '../platform/html.js';
import { KEEP_FAILED_DAYS } from '../platform/jobs/outbox-message.entity.js';
import { sendPage } from './page.js';

/** Where the links in our emails lead, and what each one is for. */
const EMAIL_LINKS = {
  '/sign-up': 'Confirm your email',
  '/invitation': 'Choose your password',
  '/reset-password': 'Choose a new password',
};

/**
 * Lets links in emails open the mobile app, and has the pages for whoever opens one without it. Read the page about
 * deleting an account once, and correct it for your project. See docs/mobile-app.md.
 */
export function appLinkRoutes({ app, mobile, payments, retention, backup }: AppConfig): Router {
  const { androidApps, appleApps, storeLinks } = mobile;
  const { title, supportEmail } = app;
  const router = Router();
  const file = (name: string, content: object) =>
    router.get(`/.well-known/${name}`, (_req, res) => {
      res.set('Cache-Control', 'public, max-age=300').json(content);
    });

  if (androidApps.length > 0) {
    const entries = androidApps.map(({ packageName, fingerprints }) => ({
      relation: ['delegate_permission/common.handle_all_urls'],
      target: { namespace: 'android_app', package_name: packageName, sha256_cert_fingerprints: fingerprints },
    }));
    file('assetlinks.json', entries);
  }
  if (appleApps.length > 0) {
    const components = Object.keys(EMAIL_LINKS).map((path) => ({ '/': path }));
    file('apple-app-site-association', { applinks: { details: [{ appIDs: appleApps, components }] } });
  }

  // A project with a website has its own pages there.
  if (app.webUrl === app.publicUrl) {
    const stores = storeLinks.map((link) => html`<a class="button" href="${link}">${storeName(link)}</a>`);
    for (const [path, purpose] of Object.entries(EMAIL_LINKS)) {
      const content = html`<p>
          Open the link from our email on the phone that has ${title}. The app then opens by itself.
        </p>
        <p>You don't have the app yet? Install it first, and then open the link again.</p>
        ${stores}`;
      router.get(path, (_req, res) => sendPage(res, purpose, content));
    }
    // Payment providers send people here afterwards.
    router.get('/payments/:id', (_req, res) => {
      const content = html`<p>
        You can close this page and go back to ${title}. The app shows whether your payment has arrived.
      </p>`;
      sendPage(res, 'Back to the app', content);
    });
  }

  if (supportEmail) {
    const content = html`<h2>In the app</h2>
      <p>
        Open ${title}, go to the settings of your account, and choose to delete it. You need your password, and a code
        if you use two-step sign-in. It happens at once, and can't be undone.
      </p>
      <h2>Without the app</h2>
      <p>
        Write to <a href="mailto:${supportEmail}">${supportEmail}</a> from the email address of your account, and ask us
        to delete it. We may ask you something first, to make sure that it is you.
      </p>
      <h2>What is deleted</h2>
      <p>
        Your name, email address and password, your devices, your messages in the app, and everything else that only
        belongs to you.
      </p>
      <h2>What is kept, and for how long</h2>
      <ul>
        ${payments.providers.length > 0 ? KEPT_PAYMENTS : ''}
        <li>
          The history of who did what and the logs of our servers, which protect everybody's data, for
          ${String(retention.auditDays)} days. They have the internet addresses and devices that your account was used
          from. Your name and email address are masked.
        </li>
        <li>Emails to you that could not be sent, for ${String(KEEP_FAILED_DAYS)} days.</li>
        ${backup.keepDays > 0 ? html`<li>Backups of our database, for ${String(backup.keepDays)} days.</li>` : ''}
      </ul>`;
    router.get('/delete-account', (_req, res) => sendPage(res, `Delete your ${title} account`, content));
  }
  return router;
}

const KEPT_PAYMENTS = html`<li>
  Payments and what they were for, because tax law asks us to keep them. Your name and email address are not with them
  any more.
</li>`;

const STORES: Record<string, string> = { 'play.google.com': 'Google Play', 'apps.apple.com': 'App Store' };
function storeName(link: string): string {
  const { hostname } = new URL(link);
  return STORES[hostname] ?? hostname;
}
