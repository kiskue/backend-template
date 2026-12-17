import { describe, expect, it } from 'vitest';
import { mask } from '../../../src/modules/audit/audit-values.js';

describe('mask [ISO 8.11]', () => {
  it.each([
    ['juan@gmail.com', 'j***@gmail.com'],
    ['+63 917 123 4567', '***4567'],
    ['Ñoño', 'Ñ***'],
    ['👍🏽 thumbs', '👍🏽***'],
    ['Al', '***'],
    [42, '***'],
  ])('masks %s', (value, expected) => {
    expect(mask(value)).toBe(expected);
  });
});
