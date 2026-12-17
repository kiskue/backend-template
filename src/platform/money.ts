/** Sums above this are refused. Even a thousand of them together are still exact numbers. */
export const MAX_AMOUNT = 999_999_999_999;

/** `1995000` and `PHP` become `₱19,950.00`. Stored amounts are whole numbers in the smallest unit. */
export function formatMoney(amount: number, currency: string): string {
  const format = new Intl.NumberFormat('en-PH', { style: 'currency', currency });
  return format.format(amount / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2));
}
