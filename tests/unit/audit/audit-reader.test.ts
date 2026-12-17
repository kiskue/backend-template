import { describe, expect, it } from 'vitest';
import { cell } from '../../../src/modules/audit/audit-reader.js';

describe('a value in the exported audit trail', () => {
  it.each([
    ['nothing', null, ''],
    ['a number', 42, '42'],
    ['a date', new Date(Date.UTC(2026, 11, 16)), '2026-12-16T00:00:00.000Z'],
    ['plain text', 'Niño Peña', 'Niño Peña'],
    ['commas, quotes and line breaks', 'a,"b"\r\nc', '"a,""b""\r\nc"'],
    ['an object', { status: { old: 'a', new: 'b' } }, '"{""status"":{""old"":""a"",""new"":""b""}}"'],
  ])('can be %s', (_what, value, text) => {
    expect(cell(value)).toBe(text);
  });

  it.each(['=1+1', '+1', '-1', '@SUM(A1)', '\t=1+1', '\r=1+1'])('is never run as a formula: %j', (value) => {
    expect(cell(value).replaceAll('"', '')).toBe(`'${value}`);
  });

  it('is not run as a formula when it also needs quotes', () => {
    expect(cell('=HYPERLINK("https://evil.example","Open")')).toBe('"\'=HYPERLINK(""https://evil.example"",""Open"")"');
  });
});
