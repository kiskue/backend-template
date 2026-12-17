import { execFile } from 'node:child_process';
import { cp, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { inject } from 'vitest';

const COPIED = [
  ...['src', 'tests', 'scripts', 'openapi', 'migrations', 'package.json', 'tsconfig.json', 'vitest.config.ts'],
  ...['eslint.config.js', '.prettierrc.json', '.env.example', 'ecosystem.config.cjs'],
];
const TOOLS = {
  tsx: 'tsx/dist/cli.mjs',
  tsc: 'typescript/bin/tsc',
  eslint: 'eslint/bin/eslint.js',
  prettier: 'prettier/bin/prettier.cjs',
  vitest: 'vitest/vitest.mjs',
};

/** A copy of this project, for testing commands that change its files. */
export async function copyProject() {
  const folder = await mkdtemp(join(tmpdir(), 'project-copy-'));
  for (const name of COPIED) await cp(name, join(folder, name), { recursive: true });
  await symlink(resolve('node_modules'), join(folder, 'node_modules'), 'junction');
  const { mysql, redisUrl, s3 } = inject('servers');
  const env = {
    ...process.env,
    TEST_MYSQL_URL: `mysql://root:${mysql.rootPassword}@${mysql.host}:${mysql.port}`,
    TEST_REDIS_URL: redisUrl,
    TEST_S3_URL: s3.endpoint,
    NO_COLOR: '1',
  };
  return {
    folder,
    /** Runs a tool inside the copy. `output` is everything that it printed. */
    run(tool: keyof typeof TOOLS, ...args: string[]): Promise<{ works: boolean; output: string }> {
      const path = join('node_modules', TOOLS[tool]);
      return new Promise((done) => {
        execFile(process.execPath, [path, ...args], { cwd: folder, env, maxBuffer: 2 ** 26 }, (error, stdout, stderr) =>
          done({ works: error === null, output: `${stdout}${stderr}` }),
        );
      });
    },
    async stop() {
      // First only the link. The real folder behind it belongs to the project.
      await rm(join(folder, 'node_modules'), { force: true });
      await rm(folder, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

export type ProjectCopy = Awaited<ReturnType<typeof copyProject>>;
