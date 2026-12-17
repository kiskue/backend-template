import { type FindOperator, Like } from 'typeorm';

/** Matches values that start with `text`. Signs with a meaning in SQL, such as `%`, are taken literally. */
export const startsWith = (text: string): FindOperator<string> => Like(`${text.replace(/[\\%_]/g, '\\$&')}%`);

/**
 * Check this before searching an ASCII column, such as an email address, for what somebody typed. MySQL
 * answers with an error when the text contains letters like ñ, which the column can't contain anyway.
 */
export const isAscii = (text: string): boolean => /^[\x20-\x7e]*$/.test(text);
