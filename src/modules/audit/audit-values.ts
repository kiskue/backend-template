import type { EntityMetadata } from 'typeorm';
import { type EntityClass, isUnlogged, sensitivityOf } from '../../platform/db/policy.js';
import type { ValueChange } from './audit-log.entity.js';

const SECRET = '[secret]';
const MAX_LENGTH = 500;

type Values = Record<string, unknown>;

/**
 * Compares two versions of a record. Leave one out for a new or a deleted record.
 * `only` names the fields that were really saved: TypeORM fills in null for fields that were left out.
 */
export function describeChanges(
  metadata: EntityMetadata,
  before: Values | undefined,
  after: Values | undefined,
  only?: ReadonlySet<string>,
): Record<string, ValueChange> {
  const changes: Record<string, ValueChange> = {};
  for (const column of metadata.columns) {
    const name = column.propertyName;
    if (name === 'updatedAt' || isUnlogged(metadata.target as EntityClass, name)) continue;
    if (only && !only.has(name)) continue;
    const oldValue = before?.[name];
    const newValue = after?.[name];
    if (same(oldValue, newValue)) continue;
    const show = (value: unknown) => protect(metadata.target as EntityClass, name, value);
    changes[name] = {
      ...(isEmpty(oldValue) ? {} : { old: show(oldValue) }),
      ...(isEmpty(newValue) ? {} : { new: show(newValue) }),
    };
  }
  return changes;
}

const isEmpty = (value: unknown) => value === null || value === undefined;

function same(a: unknown, b: unknown): boolean {
  if (isEmpty(a) && isEmpty(b)) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}

function protect(entity: EntityClass, property: string, value: unknown): unknown {
  const kind = sensitivityOf(entity, property);
  if (kind === 'secret') return SECRET;
  if (kind === 'personal') return mask(value);
  if (Buffer.isBuffer(value)) return `[${value.length} bytes]`;
  if (typeof value === 'object' && !(value instanceof Date)) {
    const text = JSON.stringify(value);
    return text.length > MAX_LENGTH ? shorten(text) : value;
  }
  return typeof value === 'string' ? shorten(value) : value;
}

const shorten = (text: string) =>
  text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH)}… [${text.length - MAX_LENGTH} more characters]` : text;

/** Enough to recognise a value, not enough to learn it: `j***@gmail.com`, `***4567`, `J***`. */
export function mask(value: unknown): string {
  if (typeof value !== 'string') return '***';
  const text = value.trim();
  const at = text.lastIndexOf('@');
  if (at > 0) return `${firstLetter(text)}***${text.slice(at)}`;
  if (/^\+?[\d\s()-]{7,}$/.test(text)) return `***${text.replace(/\D/g, '').slice(-4)}`;
  return text.length > 2 ? `${firstLetter(text)}***` : '***';
}

/** Whole characters, so an emoji or accented letter isn't cut in half. */
const firstLetter = (text: string) => [...new Intl.Segmenter().segment(text)][0]?.segment ?? '';
