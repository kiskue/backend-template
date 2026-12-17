import { stdin, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';

export interface Prompter {
  /** False when nobody can answer, for example in CI or a deploy script. */
  readonly interactive: boolean;
  /** Anything but "y" or "yes" means no. */
  confirm(question: string): Promise<boolean>;
  /** True only when the person types `expected` exactly. */
  typeName(question: string, expected: string): Promise<boolean>;
}

export const terminal: Prompter = {
  interactive: Boolean(stdin.isTTY && stdout.isTTY && !process.env.CI),
  async confirm(question) {
    return /^y(es)?$/i.test(await ask(`${question} [y/N] `));
  },
  async typeName(question, expected) {
    return (await ask(`${question} `)) === expected;
  },
};

async function ask(question: string): Promise<string> {
  if (!terminal.interactive) return '';
  const readline = createInterface({ input: stdin, output: stdout });
  try {
    return (await readline.question(question)).trim();
  } finally {
    readline.close();
  }
}
