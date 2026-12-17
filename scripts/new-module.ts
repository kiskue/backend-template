import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { format, resolveConfig } from 'prettier';

/** Makes a table, its API, permissions and tests for a new feature, ready to be changed. */
const USAGE = `Usage: npm run new:module purchase-orders
  --image             give every record an image
  --singular <name>   when leaving out the "s" is not right, for example: movies -- --singular movie`;
const MARKER = '// New modules go above this line';

class Problem extends Error {}

function singularOf(plural: string): string {
  if (plural.endsWith('ies')) return plural.replace(/ies$/, 'y');
  if (/(ss|sh|ch|x|us)es$/.test(plural) && !/(house|cause|clause)s$/.test(plural)) return plural.replace(/es$/, '');
  return plural.replace(/s$/, '');
}

function namesFor(things: string, thing: string) {
  const inClass = (name: string) =>
    name.replace(/(^|-)([a-z])/g, (_all, _dash, letter: string) => letter.toUpperCase());
  const inCode = (name: string) => name.replace(/-([a-z])/g, (_all, letter: string) => letter.toUpperCase());
  const inText = (name: string) => name.replaceAll('-', ' ');
  const asTitle = (name: string) => inText(name).replace(/^./, (letter) => letter.toUpperCase());
  return {
    thing,
    things,
    Thing: inClass(thing),
    Things: inClass(things),
    thingVar: inCode(thing),
    thingsVar: inCode(things),
    table: things.replaceAll('-', '_'),
    title: inText(things),
    Title: asTitle(things),
    Single: asTitle(thing),
    aSingle: `${/^([aeio]|u(?!ni|s))/.test(thing) ? 'an' : 'a'} ${inText(thing)}`,
  };
}

/** `{{name}}` is filled in. Text between `{{#image}}` and `{{/image}}` is only for modules with an image. */
function render(file: string, names: Record<string, string>, image: boolean): string {
  return readFileSync(`scripts/module-template/${file}.ts.txt`, 'utf8')
    .replace(/\{\{([#^])image\}\}\n?(.*?)\{\{\/image\}\}\n?/gs, (_all, kind: string, text: string) =>
      (kind === '#') === image ? text : '',
    )
    .replace(/\{\{(\w+)\}\}/g, (all, name: string) => names[name] ?? all);
}

/** Adds each line at its own marker comment, and the import below the other imports. */
function register(path: string, lines: string[], addedImport?: string): string {
  const parts = readFileSync(path, 'utf8').split(MARKER);
  if (parts.length !== lines.length + 1) {
    throw new Problem(`${path} needs the comment "${MARKER}" in ${lines.length} place(s). Put it back and try again`);
  }
  const text = parts.map((part, index) => (index < lines.length ? `${part}${lines[index] ?? ''}\n${MARKER}` : part));
  if (!addedImport) return text.join('');
  const whole = text.join('');
  const end = whole.indexOf(';\n', whole.lastIndexOf('\nimport ')) + 2;
  return `${whole.slice(0, end)}${addedImport}\n${whole.slice(end)}`;
}

async function create(things: string, thing: string, image: boolean): Promise<void> {
  if (!/^[a-z]+(-[a-z]+)*s$/.test(things) || !/^[a-z]+(-[a-z]+)*$/.test(thing) || thing === things) {
    throw new Problem(`Use a plural that ends in "s", in small letters with dashes.\n\n${USAGE}`);
  }
  const names = namesFor(things, thing);
  const { Thing, Things, thingVar, thingsVar, table } = names;
  const folder = `src/modules/${things}`;
  const created = {
    [`${folder}/${thing}.entity.ts`]: render('entity', names, image),
    [`${folder}/${things}.service.ts`]: render('service', names, image),
    [`src/api/v1/${things}.routes.ts`]: render('routes', names, image),
    [`tests/integration/${things}.test.ts`]: render('test', names, image),
  };
  const taken = [folder, ...Object.keys(created)].find((path) => existsSync(path));
  if (taken) throw new Problem(`${taken} already exists`);
  if (new RegExp(`^  ${Thing},`, 'm').test(readFileSync('src/app/entities.ts', 'utf8'))) {
    throw new Problem(`There already is a table called ${Thing}`);
  }
  const container =
    readFileSync('src/app/container.ts', 'utf8') + readFileSync('src/modules/auth/create-auth.ts', 'utf8');
  if (new RegExp(`^  ${thingsVar}: `, 'm').test(container))
    throw new Problem(`"${thingsVar}" is already used in the container`);

  const changed = {
    'src/app/entities.ts': register(
      'src/app/entities.ts',
      [`${Thing},`],
      `import { ${Thing} } from '../modules/${things}/${thing}.entity.js';`,
    ),
    'src/app/container.ts': register(
      'src/app/container.ts',
      [`${thingsVar}: ${Things}Service;`, `${thingsVar}: new ${Things}Service(db${image ? ', files' : ''}),`],
      `import { ${Things}Service } from '../modules/${things}/${things}.service.js';`,
    ),
    'src/modules/roles/permissions.ts': register('src/modules/roles/permissions.ts', [
      `'${things}.read': { description: 'See ${names.title}' },
       '${things}.write': { description: 'Add, change and delete ${names.title}' },`,
    ]),
    'src/api/v1/index.ts': register(
      'src/api/v1/index.ts',
      [`...${thingVar}Routes,`],
      `import { ${thingVar}Routes } from './${things}.routes.js';`,
    ),
  };

  // Everything was checked above, so a mistake never leaves a half-made module behind.
  const options = await resolveConfig('package.json');
  for (const [path, text] of Object.entries({ ...created, ...changed })) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, await format(text, { ...options, filepath: path }));
  }
  console.log(`Created\n${list(Object.keys(created))}\nChanged\n${list(Object.keys(changed))}

Next
  1. Add your columns to ${thing}.entity.ts, and the same fields to ${things}.routes.ts
  2. npm run db:sync    makes the table "${table}", and the SQL file for the servers
  3. npm run openapi    updates the description of the API
  4. npm run check      runs every check and test
Admins can use it right away. Other roles need the permission ${things}.read or ${things}.write.`);
}

const list = (paths: string[]) => paths.map((path) => `  ${path}`).join('\n');

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { image: { type: 'boolean', default: false }, singular: { type: 'string' } },
  });
  const [things, ...rest] = positionals;
  if (!things || rest.length > 0) throw new Problem(USAGE);
  await create(things, values.singular ?? singularOf(things), values.image);
} catch (error) {
  const known = error instanceof Problem || String((error as { code?: string }).code).startsWith('ERR_PARSE_ARGS');
  if (!known) throw error;
  console.error(`\n${(error as Error).message}`);
  process.exitCode = 1;
}
