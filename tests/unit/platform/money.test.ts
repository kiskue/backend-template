import { expect, it } from 'vitest';
import { formatMoney } from '../../../src/platform/money.js';

it.each([
  [1_995_000, 'PHP', '₱19,950.00'],
  [5, 'PHP', '₱0.05'],
  [0, 'USD', '$0.00'],
  // Some currencies have no cents, and some have three digits.
  [1_995, 'JPY', '¥1,995'],
  [1_995, 'KWD', 'KWD 1.995'],
])('shows %i %s as %s', (amount, currency, text) => {
  expect(formatMoney(amount, currency).replaceAll('\u00a0', ' ')).toBe(text);
});
