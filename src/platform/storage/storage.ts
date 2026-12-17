import { randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';

/** Where files are kept. Every kind of storage behaves the same and passes the same tests. */
export interface Storage {
  /** Takes over a finished file from the temporary folder. */
  save(name: string, path: string): Promise<void>;
  open(name: string): Promise<Readable>;
  /** Also fine when the file is already gone. */
  remove(name: string): Promise<void>;
  /** An address that opens the file without a login, for at most 15 minutes. */
  link(name: string, options?: LinkOptions): Promise<string>;
  /** Every stored file, for the nightly cleanup. */
  list(): AsyncIterable<StoredObject>;
}

export interface LinkOptions {
  /** Makes the browser save the file under this name instead of showing it. */
  downloadAs?: string;
}

export interface StoredObject {
  name: string;
  savedAt: Date;
}

/** The kinds of files that can be stored. To allow another one, also change `documentType`. */
export const FILE_TYPES = {
  webp: 'image/webp',
  pdf: 'application/pdf',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
} as const;
export type Extension = keyof typeof FILE_TYPES;

/** Random, so nobody can guess it, and nothing that a user typed ends up in a path. */
export const newFileName = (extension: Extension): string => `${randomBytes(16).toString('hex')}.${extension}`;

const FILE_NAME = new RegExp(`^[0-9a-f]{32}\\.(${Object.keys(FILE_TYPES).join('|')})$`);
export const isFileName = (name: string): boolean => FILE_NAME.test(name);
export const extensionOf = (name: string): Extension => name.slice(name.indexOf('.') + 1) as Extension;

export const LINK_MS = 15 * 60_000;
const STEP_MS = 5 * 60_000;

/**
 * Links are made as if it was the last full 5 minutes. So a file keeps the same address for a while, and
 * browsers and phones use the copy they already have instead of loading it again.
 */
export const linkStart = (now = Date.now()): Date => new Date(now - (now % STEP_MS));
