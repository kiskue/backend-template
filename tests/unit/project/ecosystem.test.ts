import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';

const server = realpathSync(mkdtempSync(join(tmpdir(), 'server-')));
afterAll(() => rmSync(server, { recursive: true }));

function processesIn(folder: string, settings?: string) {
  mkdirSync(folder, { recursive: true });
  copyFileSync('ecosystem.config.cjs', join(folder, 'ecosystem.config.cjs'));
  writeFileSync(join(folder, 'package.json'), '{ "name": "shop-api" }');
  if (settings) writeFileSync(join(folder, '.env'), settings);
  const { apps } = createRequire(import.meta.url)(join(folder, 'ecosystem.config.cjs')) as {
    apps: { name: string; cwd: string }[];
  };
  return apps.map(({ name, cwd }) => ({ name, cwd }));
}

it('two environments on one server have processes of their own', () => {
  const names = (env: string) =>
    processesIn(join(server, env, 'releases', '1'), `APP_NAME='shop'\nAPP_ENV=${env}\n`).map(({ name }) => name);
  expect([...names('dev'), ...names('staging')]).toEqual([
    'shop-dev-api',
    'shop-dev-worker',
    'shop-staging-api',
    'shop-staging-worker',
  ]);
});

it('a release runs from the link that moves to each new one, and anything else from its own folder', () => {
  const release = processesIn(join(server, 'shop', 'releases', '2'), 'APP_NAME=shop\nAPP_ENV=production\n');
  expect(release.map(({ cwd }) => cwd)).toEqual(Array(2).fill(join(server, 'shop', 'current')));
  const folder = join(server, 'project');
  expect(processesIn(folder)[0]).toEqual({ name: 'shop-api-local-api', cwd: folder });
});
