export interface Html {
  value: string;
}

/** Only for text that is HTML already and has nothing in it that a person typed. */
export const raw = (value: string): Html => ({ value });

/** Escapes everything that is put into it, except parts that were made the same way. */
export function html(strings: TemplateStringsArray, ...values: (string | Html | Html[])[]): Html {
  const parts = values.map((value) =>
    typeof value === 'string' ? escapeHtml(value) : [value].flat().map((part) => part.value),
  );
  return raw(strings.map((text, index) => text + [parts[index] ?? ''].flat().join('')).join(''));
}

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => ENTITIES[char] ?? char);
