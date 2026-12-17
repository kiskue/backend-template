import { parseArgs } from 'node:util';
import { expect, it } from 'vitest';
import { ConfigError } from '../../../src/platform/config/config.js';
import { BackupError } from '../../../src/platform/db/backup/encrypted-file.js';
import { SchemaError } from '../../../src/platform/db/schema/error.js';
import { explain } from '../../../src/platform/explain.js';

const thrownBy = (work: () => unknown): unknown => {
  try {
    return work();
  } catch (error) {
    return error;
  }
};

it('shows only the message when it already says what to do', () => {
  expect(explain(new ConfigError(['PORT: is missing']))).toBe('The settings are not valid:\n  - PORT: is missing');
  expect(explain(new SchemaError('Run it again'))).toBe('Run it again');
  expect(explain(new BackupError('It is damaged'))).toBe('It is damaged');
  const misspelled = thrownBy(() => parseArgs({ args: ['--colour'], options: {} }));
  expect(explain(misspelled)).toMatch(/^Unknown option '--colour'/);
});

it('shows where it happened for everything else, and never a secret [ISO 8.15]', () => {
  expect(explain(new TypeError('x is not a function'))).toMatch(/^TypeError: x is not a function\n +at /);
  expect(explain('stopped')).toBe('stopped');
  expect(explain(new Error('redis://:hunter2hunter2@127.0.0.1:6379 is down'))).not.toContain('hunter2');
});
