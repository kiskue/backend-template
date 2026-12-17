import { parseArgs } from 'node:util';
import { createContainer } from '../app/container.js';
import { User } from '../modules/users/user.entity.js';
import { terminal } from '../platform/cli/prompt.js';
import { print, runCommand } from '../platform/cli/run.js';
import { SchemaError } from '../platform/db/schema/migrations.js';

const HELP = `Creates an admin, or lets one back in who lost the password, the phone and the recovery codes.

  npm run admin -- --email you@company.com --name "Your Name"

It prints a link to choose a password. An account that already exists becomes an admin, its devices are
signed out, its old password stops working and its two-step sign-in is turned off.`;

await runCommand(async (config) => {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', default: false },
      email: { type: 'string' },
      name: { type: 'string', default: 'Admin' },
      yes: { type: 'boolean', default: false },
    },
  });
  const email = values.email?.trim().toLowerCase();
  if (values.help || !email) return print(HELP);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new SchemaError(`"${email}" is not an email address`);
  const container = await createContainer(config, 'api');
  try {
    const exists = await container.db.getRepository(User).existsBy({ email });
    if (exists && !values.yes) {
      const question = `${email} already has an account. Make it an admin, sign it out everywhere, and remove its password and two-step sign-in?`;
      if (!(await terminal.confirm(question))) {
        print('Nothing was changed. Add --yes to agree without a question');
        return 1;
      }
    }
    print(
      `Open this link to choose a password. It works once:\n\n  ${await container.users.makeAdmin(email, values.name)}`,
    );
  } finally {
    await container.close();
  }
});
