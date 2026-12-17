import { describe, expect, it } from 'vitest';
import { SignedLinks } from '../../../src/platform/storage/signed-links.js';
import { extensionOf, isFileName, newFileName } from '../../../src/platform/storage/storage.js';

const links = new SignedLinks('a secret that is long enough for a test', 'https://api.shop.test/files');
const name = newFileName('pdf');
const NOON = Date.parse('2026-12-16T12:00:00Z');
const MINUTE = 60_000;

/** Opens the link, as the file route does. */
function open(link: string, now: number, { name: other, ...changes }: { name?: string; [key: string]: unknown } = {}) {
  const { pathname, searchParams } = new URL(link);
  const opened = other ?? pathname.split('/').at(-1) ?? '';
  return links.check(opened, { ...Object.fromEntries(searchParams), ...changes }, now);
}
const codeOf = (work: () => unknown) => {
  try {
    work();
  } catch (error) {
    return (error as { code: string }).code;
  }
  return 'worked';
};

describe('links to files [ISO 5.15]', () => {
  it('work for 10 to 15 minutes', () => {
    for (const made of [NOON, NOON + 2 * MINUTE, NOON + 5 * MINUTE - 1]) {
      const link = links.make(name, '', made);
      expect(codeOf(() => open(link, NOON + 15 * MINUTE - 1))).toBe('worked');
      expect(codeOf(() => open(link, NOON + 15 * MINUTE))).toBe('LINK_EXPIRED');
    }
  });

  it('stay the same for 5 minutes, so browsers can use the copy they already have', () => {
    expect(links.make(name, '', NOON)).toBe(links.make(name, '', NOON + 5 * MINUTE - 1));
    expect(links.make(name, '', NOON)).not.toBe(links.make(name, '', NOON + 5 * MINUTE));
  });

  it('can not be changed', () => {
    const link = links.make(name, 'Resibo ni Niña.pdf', NOON);
    expect(open(link, NOON).downloadAs).toBe('Resibo ni Niña.pdf');
    const later = String(Date.now());
    for (const changes of [
      { name: newFileName('pdf') },
      { expires: later },
      { as: 'invoice.hta' },
      { as: '' },
      { signature: 'x' },
      { signature: '' },
    ]) {
      expect(
        codeOf(() => open(link, NOON, changes)),
        JSON.stringify(changes),
      ).toBe('LINK_NOT_VALID');
    }
  });

  it('are refused without their parts, or with a part given twice', () => {
    const { searchParams } = new URL(links.make(name, '', NOON));
    const query = Object.fromEntries(searchParams);
    for (const wrong of [{}, { ...query, signature: undefined }, { ...query, expires: [query.expires, '1'] }]) {
      expect(codeOf(() => links.check(name, wrong, NOON))).toBe('LINK_NOT_VALID');
    }
  });

  it('are different for every secret', () => {
    const others = new SignedLinks('another secret that is long enough', 'https://api.shop.test/files');
    expect(codeOf(() => open(others.make(name, '', NOON), NOON))).toBe('LINK_NOT_VALID');
  });
});

describe('names of stored files', () => {
  it('are random and end in the type', () => {
    expect(isFileName(name)).toBe(true);
    expect(extensionOf(name)).toBe('pdf');
    expect(newFileName('webp')).not.toBe(newFileName('webp'));
  });

  it.each([
    '../../.env',
    `${'a'.repeat(32)}.exe`,
    `${'a'.repeat(32)}.pdf/..`,
    `${'A'.repeat(32)}.pdf`,
    '',
    `x\n${name}`,
  ])('are never %j', (wrong) => expect(isFileName(wrong)).toBe(false));
});
