import { createHash } from 'node:crypto';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { PasswordRules } from '../../../src/modules/auth/password-rules.js';
import { hashPassword, verifyPassword } from '../../../src/modules/auth/passwords.js';

const logger = pino({ level: 'silent' });
const GOOD = 'violet tram under rain';

describe('password hashes [ISO 5.17] [ISO 8.24]', () => {
  it('use argon2id with the recommended cost and a new salt each time', async () => {
    const [first, second] = await Promise.all([hashPassword(GOOD), hashPassword(GOOD)]);
    expect(first).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$[\w+/]{22}\$[\w+/]{43}$/);
    expect(first).not.toBe(second);
    expect(await verifyPassword(GOOD, first)).toEqual({ ok: true, needsRehash: false });
    expect(await verifyPassword(`${GOOD} `, first)).toEqual({ ok: false, needsRehash: false });
  });

  it('accept the same letters typed on another keyboard', async () => {
    const hash = await hashPassword('el niño come piña hoy');
    expect((await verifyPassword('el niño come piña hoy', hash)).ok).toBe(true);
  });

  it('made by other tools or with an older cost still work, and ask to be renewed', async () => {
    // Made with the package @node-rs/argon2.
    const other = '$argon2id$v=19$m=8192,t=3,p=1$uROLum8TTjEJ9KW6vCe/qw$QFe+feHoEbHW4kVa8VZw60agFjFX5zJkcm5XWSXglPg';
    expect(await verifyPassword('hunter2 hunter2', other)).toEqual({ ok: true, needsRehash: true });
    expect(await verifyPassword('hunter2 hunter3', other)).toEqual({ ok: false, needsRehash: false });
    await expect(verifyPassword('x', '$2b$10$abcdefghijklmnopqrstuv')).rejects.toThrow('unknown format');
  });
});

describe('password rules [ISO 5.17]', () => {
  const rules = (options: Partial<ConstructorParameters<typeof PasswordRules>[0]> = {}) =>
    new PasswordRules({ minLength: 15, leakCheck: false, logger, ...options });
  const problem = async (password: string, known: string[] = [], options = {}) => {
    const failure = await rules(options)
      .check(password, known)
      .then(() => undefined)
      .catch((error: unknown) => error as { fields: { field: string; message: string }[] });
    return failure?.fields[0]?.message;
  };

  it('want 15 to 128 characters of any kind', async () => {
    expect(await problem('violet tram un')).toContain('at least 15');
    expect(await problem('violet tram und')).toBeUndefined();
    expect(await problem('🚲 paw nag-iisa ako 🌧️')).toBeUndefined();
    expect(await problem(`${GOOD} `.repeat(5) + 'abcdefghijklm')).toBeUndefined();
    expect(await problem('violet tram under rain, '.repeat(6))).toContain('at most 128');
  });

  it.each([
    'aaaaaaaaaaaaaaaa',
    'abababababababab',
    'passwordpassword',
    'password1234567',
    'P@ssword-2026-2026',
    'abcdefghijklmnop',
    '1234567890123456',
    'qwertyuiopasdfghjkl',
    'Welcome2026Welcome!',
  ])('refuse the well-known "%s"', async (password) => {
    expect(await problem(password)).toContain('too easy');
  });

  it('refuse a password made from the email, name or app', async () => {
    const known = ['juan.delacruz@gmail.com', 'Juan Dela Cruz', 'my-shop', 'My Shop'];
    expect(await problem('JuanDelaCruz2026!', known)).toContain('too easy');
    expect(await problem('my-shop-my-shop-1', known)).toContain('too easy');
    expect(await problem('juan likes purple tractors', known)).toBeUndefined();
  });

  it('refuse leaked passwords without telling anyone the password', async () => {
    const asked: string[] = [];
    const hash = createHash('sha1').update(GOOD).digest('hex').toUpperCase();
    const answer = (line: string) => (url: unknown) => {
      asked.push(String(url));
      return Promise.resolve(new Response(`0018A45C4D1DEF81644B54AB7F969B88D65:3\r\n${line}`));
    };
    const check = (line: string) => problem(GOOD, [], { leakCheck: true, fetch: answer(line) as typeof fetch });
    expect(await check(`${hash.slice(5)}:12`)).toContain('data leak');
    // The service mixes in invented entries with a count of 0.
    expect(await check(`${hash.slice(5)}:0`)).toBeUndefined();
    expect(asked[0]).toBe(`https://api.pwnedpasswords.com/range/${hash.slice(0, 5)}`);
  });

  it('still work when the leak service is down', async () => {
    const down = () => Promise.reject(new Error('down'));
    expect(await problem(GOOD, [], { leakCheck: true, fetch: down })).toBeUndefined();
    const broken = () => Promise.resolve(new Response('no', { status: 503 }));
    expect(await problem(GOOD, [], { leakCheck: true, fetch: broken })).toBeUndefined();
  });
});
