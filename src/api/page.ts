import type { Response } from 'express';
import { type Html, html } from '../platform/html.js';

/** Nothing else on the page works, whatever ends up in it. */
const POLICY = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";

/** One of the few pages that the API shows to people itself. Only the test payment page has a `form`. */
export function sendPage(res: Response, title: string, content: Html, { form = false } = {}): void {
  res.set('Content-Security-Policy', form ? POLICY : `${POLICY}; form-action 'none'`);
  res.set('Cache-Control', 'no-store');
  const page = html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title}</title>
        <style>
          body {
            font:
              16px/1.5 system-ui,
              sans-serif;
            max-width: 32rem;
            margin: 3rem auto;
            padding: 0 1rem;
            color: #1f2937;
          }
          .amount {
            font-size: 2rem;
            margin: 0 0 1.5rem;
          }
          a {
            color: #1a56db;
          }
          button,
          .button {
            display: block;
            box-sizing: border-box;
            width: 100%;
            margin: 0.75rem 0;
            padding: 0.75rem;
            border: 0;
            border-radius: 0.5rem;
            background: #1a56db;
            color: #fff;
            font: inherit;
            text-align: center;
            text-decoration: none;
          }
        </style>
      </head>
      <body>
        <h1>${title}</h1>
        ${content}
      </body>
    </html>`;
  res.type('html').send(page.value);
}
