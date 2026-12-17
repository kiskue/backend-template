import { globSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** Direction marks, zero-width characters and control characters other than tab and line breaks. */
const HIDDEN = /[\p{Cf}\p{Cc}]/gu;
const FINE = new Set(['\n', '\r', '\t', '\u200d']);

describe('source files', () => {
  it('contain no invisible characters, which can make code look different from what it does [ISO 8.28]', () => {
    const files = ['src', 'scripts', 'tests', 'migrations', 'deploy', '.github']
      .flatMap((folder) => globSync(`${folder}/**/*.{ts,js,cjs,sh,sql,yml}`))
      .concat(globSync('*.{js,cjs,ts,json,yaml}'));
    expect(files.length).toBeGreaterThan(100);
    const found = files.flatMap((file) => {
      const hidden = [...readFileSync(file, 'utf8').matchAll(HIDDEN)].filter(([char]) => !FINE.has(char));
      return hidden.map(([char]) => `${file}: U+${char.codePointAt(0)?.toString(16).padStart(4, '0')}`);
    });
    expect(found).toEqual([]);
  });
});
