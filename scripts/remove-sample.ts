import { existsSync, globSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { format, resolveConfig } from 'prettier';
import { terminal } from '../src/platform/cli/prompt.js';

/** Removes the sample products, orders and documents, when you don't need them as an example any more. */
const SAMPLE = [
  'src/modules/products',
  'src/modules/orders',
  'src/modules/documents',
  'src/api/v1/products.routes.ts',
  'src/api/v1/orders.routes.ts',
  'src/api/v1/documents.routes.ts',
  'tests/integration/products.test.ts',
  'tests/integration/orders.test.ts',
  'tests/integration/documents.test.ts',
];
/** This command, which has nothing to do afterwards. */
const ITSELF = ['scripts/remove-sample.ts', 'tests/integration/project/remove-sample.test.ts'];
/** Their lines that belong to the sample end with this comment. */
const MARKED = [
  'src/app/entities.ts',
  'src/app/container.ts',
  'src/modules/roles/permissions.ts',
  'src/api/v1/index.ts',
];
const MARK = /\/\/ sample$/;
const USES = /modules\/(products|orders|documents)\/|\/(products|orders|documents)\.routes\.js/;
const STATEMENT = /^(CREATE|ALTER) TABLE `(products|orders|order_items|documents)` /m;

class Problem extends Error {}

const linesOf = (path: string) => readFileSync(path, 'utf8').split(/\r?\n/);

/** Your own files that import something from the sample. They would break. */
function usersOfSample(): string[] {
  const own = globSync('{src,tests}/**/*.ts')
    .map((path) => path.replaceAll('\\', '/'))
    .filter((path) => ![...SAMPLE, ...ITSELF].some((sample) => path.startsWith(sample)));
  return own.filter((path) => linesOf(path).some((line) => USES.test(line) && !MARK.test(line)));
}

async function remove(yes: boolean): Promise<void> {
  const files = SAMPLE.filter((path) => existsSync(path));
  if (files.length === 0) throw new Problem('The sample is already gone');
  const users = usersOfSample();
  if (users.length > 0) throw new Problem(`These files use the sample. Change them first:\n${list(users)}`);
  const migrations = readdirSync('migrations').filter((name) => name.endsWith('.sql'));
  const [first = ''] = migrations;
  // Later files can build on the sample's tables, so then they are deleted like any other table.
  const isNew = migrations.length === 1;

  console.log(`This deletes the sample products, orders and documents, also when you changed them:\n${list(files)}`);
  if (!yes && !(await terminal.confirm('Continue?'))) throw new Problem('Nothing was changed');

  const options = await resolveConfig('package.json');
  for (const path of MARKED) {
    const text = linesOf(path).filter((line) => !MARK.test(line));
    writeFileSync(path, await format(text.join('\n'), { ...options, filepath: path }));
  }
  if (isNew) {
    const statements = readFileSync(`migrations/${first}`, 'utf8').split(/(?<=;)\r?\n\r?\n/);
    writeFileSync(`migrations/${first}`, statements.filter((sql) => !STATEMENT.test(sql)).join('\n\n'));
  }
  const scripts = linesOf('package.json').filter((line) => !line.includes('"remove:sample"'));
  writeFileSync('package.json', scripts.join('\n'));
  for (const path of [...files, ...ITSELF]) rmSync(path, { recursive: true, force: true });

  console.log(`
The sample is gone. Next
  1. npm run openapi    updates the description of the API
  2. ${isNew ? NEW_DATABASE : 'npm run db:sync    asks whether it may delete the four tables'}
  3. npm run check      runs every check and test`);
}

const NEW_DATABASE = `Make your local database again, because it still has the tables. Everything in it is lost:
       docker compose down --volumes
       npm run setup`;
const list = (items: string[]) => items.map((item) => `  ${item}`).join('\n');

try {
  const { values } = parseArgs({ options: { yes: { type: 'boolean', default: false } } });
  await remove(values.yes);
} catch (error) {
  const known = error instanceof Problem || String((error as { code?: string }).code).startsWith('ERR_PARSE_ARGS');
  if (!known) throw error;
  console.error(`\n${(error as Error).message}`);
  process.exitCode = 1;
}
