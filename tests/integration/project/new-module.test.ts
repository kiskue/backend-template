import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyProject, type ProjectCopy } from '../../support/project-copy.js';

let copy: ProjectCopy;
beforeAll(async () => {
  copy = await copyProject();
});
afterAll(() => copy.stop());

const newModule = (...args: string[]) => copy.run('tsx', 'scripts/new-module.ts', ...args);
const tables = () => readFile(join(copy.folder, 'src/app/entities.ts'), 'utf8');

describe('npm run new:module', () => {
  it('changes nothing when the name can not be used', async () => {
    const before = await tables();
    for (const [args, reason] of [
      [[], 'Usage'],
      [['Invoices'], 'Use a plural that ends in "s"'],
      [['data'], 'Use a plural that ends in "s"'],
      [['../evils'], 'Use a plural that ends in "s"'],
      [['notifications'], 'src/modules/notifications already exists'],
      [['jobs'], '"jobs" is already used'],
      [['invoices', '--color'], "Unknown option '--color'"],
    ] as const) {
      const { works, output } = await newModule(...args);
      expect(works, args.join(' ')).toBe(false);
      expect(output, args.join(' ')).toContain(reason);
      expect(output, args.join(' ')).not.toContain('    at ');
    }
    expect(await tables()).toBe(before);
  }, 120_000);

  it('makes modules that pass type check, lint and their own tests', async () => {
    expect(await newModule('purchase-orders', '--image')).toMatchObject({ works: true });
    expect(await newModule('categories')).toMatchObject({ works: true });
    expect(await copy.run('tsx', 'scripts/openapi.ts')).toMatchObject({ works: true });

    const made = [
      ...['src/modules/purchase-orders', 'src/modules/categories', 'src/modules/roles', 'src/api/v1', 'src/app'],
      ...['tests/integration/purchase-orders.test.ts', 'tests/integration/categories.test.ts'],
    ];
    const results = await Promise.all([
      copy.run('tsc', '-p', 'tsconfig.json'),
      copy.run('eslint', ...made, '--max-warnings', '0'),
      copy.run('prettier', '--check', ...made),
      copy.run('vitest', 'run', ...made.slice(-2), 'tests/unit/project/api-rules.test.ts'),
    ]);
    for (const { works, output } of results) expect(works, output).toBe(true);
    expect(results[3].output).toContain('Test Files  3 passed (3)');
  }, 600_000);
});
