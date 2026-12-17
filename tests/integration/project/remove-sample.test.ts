import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyProject, type ProjectCopy } from '../../support/project-copy.js';

let copy: ProjectCopy;
beforeAll(async () => {
  copy = await copyProject();
});
afterAll(() => copy.stop());

const remove = (...args: string[]) => copy.run('tsx', 'scripts/remove-sample.ts', ...args);
const pathOf = (name: string) => join(copy.folder, name);

describe('npm run remove:sample', () => {
  it('changes nothing without a yes, or while something else still uses the sample', async () => {
    const unanswered = await remove();
    expect(unanswered).toMatchObject({ works: false });
    expect(unanswered.output).toContain('src/modules/products');
    expect(unanswered.output).toContain('Nothing was changed');

    const mine = pathOf('src/modules/reviews.ts');
    await writeFile(mine, "import type { Product } from './modules/products/product.entity.js';\n");
    const used = await remove('--yes');
    expect(used).toMatchObject({ works: false });
    expect(used.output).toContain('Change them first:\n  src/modules/reviews.ts\n');
    await rm(mine);
    expect(existsSync(pathOf('src/modules/products/product.entity.ts'))).toBe(true);
  }, 120_000);

  it('leaves a project that passes type check, lint and the project tests', async () => {
    const { works, output } = await remove('--yes');
    expect(works, output).toBe(true);
    expect(await copy.run('tsx', 'scripts/openapi.ts')).toMatchObject({ works: true });

    const tests = ['tests/unit/project', 'tests/integration/project/schema.test.ts'];
    const results = await Promise.all([
      copy.run('tsc', '-p', 'tsconfig.json'),
      copy.run('eslint', 'src/app', 'src/api', 'src/modules/roles', '--max-warnings', '0'),
      copy.run('prettier', '--check', 'src', 'package.json'),
      // One of these compares the SQL files with the code.
      copy.run('vitest', 'run', ...tests),
    ]);
    for (const { works, output } of results) expect(works, output).toBe(true);
    const texts = await Promise.all(
      ['src/app/container.ts', 'migrations/20261216000000_initial.sql', 'openapi/v1.json', 'package.json'].map((name) =>
        readFile(pathOf(name), 'utf8'),
      ),
    );
    for (const text of texts)
      expect(text).not.toMatch(/products|order_items|`documents`|\/documents|\/\/ sample|remove:sample/);
  }, 600_000);
});
