import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { AlertService } from '../../src/modules/notifications/alert.service.js';
import type { Email } from '../../src/modules/notifications/mailer.js';
import { Monitor } from '../../src/modules/notifications/monitor.js';
import { renderEmail } from '../../src/modules/notifications/templates.js';
import { escapeHtml } from '../../src/platform/html.js';
import { testConfig } from '../support/config.js';
import { brokenRedis } from '../support/http.js';

describe('email templates', () => {
  it('say the same in text and HTML, with the link in both', () => {
    const link = 'https://app.test/reset-password#token=abc_DEF-123';
    const { subject, text, html } = renderEmail('reset-password', { link }, 'My Shop');
    expect(subject).toBe('Reset your My Shop password');
    for (const body of [text, html]) expect(body).toContain(link);
    expect(text).toContain('It works once, for 30 minutes.');
  });

  it('escape everything that is filled in [ISO 8.28]', () => {
    const { html } = renderEmail('new-device', { device: '<script>alert(1)</script>', when: 'now' }, 'A & "B"');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('A &amp; &quot;B&quot;');
    expect(escapeHtml(`'"<>&`)).toBe('&#39;&quot;&lt;&gt;&amp;');
  });
});

describe('alerts when Redis is down [ISO 8.16]', () => {
  const setup = (send: (to: string, email: Email) => Promise<void>) => {
    const config = testConfig({ ALERT_EMAIL: 'a@ops.test,b@ops.test' });
    const mailer = { send: vi.fn(send) };
    return { mailer, alerts: new AlertService(config, brokenRedis, mailer, pino({ level: 'silent' })) };
  };

  it('are still sent, once per kind, to everyone on the list', async () => {
    const { mailer, alerts } = setup(() => Promise.resolve());
    for (let i = 0; i < 50; i += 1)
      await alerts.raise('redis.down', 'Redis is not reachable', { token: 'LEAK', tries: i });
    await alerts.raise('job.failed:x', 'The job "x" failed');
    expect(mailer.send.mock.calls.map(([to, email]) => [to, email.subject])).toEqual([
      ['a@ops.test', '[test] Backend Template: Redis is not reachable'],
      ['b@ops.test', '[test] Backend Template: Redis is not reachable'],
      ['a@ops.test', '[test] Backend Template: The job "x" failed'],
      ['b@ops.test', '[test] Backend Template: The job "x" failed'],
    ]);
    expect(JSON.stringify(mailer.send.mock.calls)).not.toContain('LEAK');
  });

  it('are tried again next time when nobody received them', async () => {
    const { mailer, alerts } = setup(() => Promise.reject(new Error('mail server is down')));
    expect(await alerts.raise('redis.down', 'Redis is not reachable')).toBe(false);
    // A job that must be sure fails then, so it runs again later.
    await expect(alerts.tell('redis.down', 'Redis is not reachable')).rejects.toMatchObject({ status: 503 });
    expect(mailer.send).toHaveBeenCalledTimes(4);
  });

  it('count as told when one of the people got it, or when it was sent a moment ago', async () => {
    const { alerts } = setup((to) => (to === 'a@ops.test' ? Promise.reject(new Error('full')) : Promise.resolve()));
    expect([await alerts.raise('x', 'Something'), await alerts.raise('x', 'Something')]).toEqual([true, true]);
  });

  it('can be quiet for longer, and say so', async () => {
    const { mailer, alerts } = setup(() => Promise.resolve());
    await alerts.raise('payment.stuck:1', 'Some payments can not be finished', {}, 86_400_000);
    expect(mailer.send.mock.calls[0]?.[1].text).toContain('The same alert is not repeated for 24 hours.');
  });
});

describe('monitor [ISO 8.16]', () => {
  it('raises an alert only when something stays down, and starts again after it worked', async () => {
    const raise = vi.fn(() => Promise.resolve(true));
    let works = false;
    const monitor = new Monitor(
      [
        {
          kind: 'redis.down',
          problem: 'Redis is not reachable',
          afterMs: 60_000,
          works: () => (works ? Promise.resolve(true) : Promise.reject(new Error('x'))),
        },
      ],
      { raise },
    );
    await monitor.check(0);
    await monitor.check(59_000);
    expect(raise).not.toHaveBeenCalled();
    await monitor.check(60_000);
    expect(raise).toHaveBeenLastCalledWith('redis.down', 'Redis is not reachable for 1 minute');
    works = true;
    await monitor.check(70_000);
    works = false;
    await monitor.check(80_000);
    await monitor.check(130_000);
    expect(raise).toHaveBeenCalledTimes(1);
  });
});
