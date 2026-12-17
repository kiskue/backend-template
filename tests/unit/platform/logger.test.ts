import { describe, expect, it } from 'vitest';
import { runWithContext } from '../../../src/platform/context.js';
import { createLogger } from '../../../src/platform/logging/logger.js';

function capture() {
  const lines: string[] = [];
  const logger = createLogger({ name: 'test', level: 'debug' }, { write: (line: string) => void lines.push(line) });
  return { logger, text: () => lines.join(''), last: () => JSON.parse(lines.at(-1) ?? '{}') as Record<string, never> };
}

describe('logger [ISO 8.11]', () => {
  it('hides credentials at any depth', () => {
    const { logger, text } = capture();
    logger.info({
      password: 'LEAK',
      user: { profile: { refreshToken: 'LEAK', list: [{ 'x-api-key': 'LEAK' }] } },
      headers: { authorization: 'LEAK', cookie: 'LEAK', 'set-cookie': ['LEAK'] },
    });
    expect(text()).not.toContain('LEAK');
  });

  it('hides credentials inside text and errors', () => {
    const { logger, text } = capture();
    logger.info('GET /files/1?exp=1&sig=LEAK with Bearer LEAK.LEAK');
    logger.error({ err: new Error('connect mysql://root:LEAK@db failed', { cause: new Error('token=x?token=LEAK') }) });
    logger.error(new Error('Bearer LEAK'));
    logger.warn('login failed: access_token=LEAK, password=LEAK');
    expect(text()).not.toContain('LEAK');
    expect(text()).toContain('connect mysql://[hidden]@db failed');
  });

  it('shortens email addresses inside text, such as an answer of the mail server', () => {
    const { logger, text } = capture();
    logger.error({ err: new Error('550 5.1.1 <juan.delacruz@example.com> User unknown') });
    logger.info('installed package@1.2.3, sent to a.b+c@mail.example.co.uk,x@example.org');
    expect(text()).toContain('<j***@example.com> User unknown');
    expect(text()).toContain('installed package@1.2.3, sent to a***@mail.example.co.uk,x***@example.org');
  });

  it('puts the request ID and actor on every line', () => {
    const { logger, last } = capture();
    runWithContext({ requestId: 'r-1', actor: { type: 'user', id: 'u-1' } }, () => logger.info('hi'));
    expect(last()).toMatchObject({ requestId: 'r-1', actor: 'user:u-1', level: 'info', msg: 'hi' });
  });

  it('survives circular objects', () => {
    const { logger, text } = capture();
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    logger.info(loop);
    expect(text()).toContain('[too deep]');
  });
});
