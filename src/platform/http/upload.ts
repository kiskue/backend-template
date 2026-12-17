import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Request, Response } from 'express';
import multer, { MulterError } from 'multer';
import { AppError, badRequest, invalidField, unavailable } from '../errors.js';
import type { Logger } from '../logging/logger.js';
import { freeSpace, GIGABYTE } from '../storage/disk-space.js';
import { readJson } from './body.js';

/** What a route accepts as a file, for example `uploads: { image: IMAGE }`. */
export interface UploadRule {
  kind: 'image' | 'document';
  maxMegabytes: number;
  required?: boolean;
}
export type UploadRules = Record<string, UploadRule>;

/** A JPEG, PNG, WebP or AVIF. It is stored as WebP, at most 2048 pixels wide or high. */
export const IMAGE: UploadRule = { kind: 'image', maxMegabytes: 10 };
/** A PDF, PPT or PPTX. It is stored exactly as it was sent. */
export const DOCUMENT: UploadRule = { kind: 'document', maxMegabytes: 50 };

/** A file that just arrived. Only its size was checked. */
export interface ReceivedFile {
  path: string;
  /** Typed by a stranger. Never use it in a path. */
  originalName: string;
}

/** A file that was checked and stored, but that no record uses yet. */
export interface StoredUpload {
  name: string;
  originalName: string;
  size: number;
  /** Only for images. */
  width: number | null;
  height: number | null;
  /** SHA-256 of what was sent, to recognise the same file. */
  fingerprint: string;
}

/** What a request does with a file: replace it, remove it (`null`), or leave it as it is (`undefined`). */
export type FileChange = StoredUpload | null | undefined;

/** Checks and stores files. The FilesService does this. */
export interface FileKeeper {
  /** `folder` is a temporary folder that this request can use. */
  keep(field: string, file: ReceivedFile, rule: UploadRule, folder: string): Promise<StoredUpload>;
  /** Deletes the ones that no record uses after all. */
  discardUnused(uploads: StoredUpload[]): Promise<void>;
}

const MEGABYTE = 1024 * 1024;
/** MySQL usually needs the same disk, and it stops when the disk is full. */
const KEEP_FREE = 2 * GIGABYTE;

/**
 * Reads requests that can contain files. Such a request is either plain JSON, or a form with the JSON in a
 * part called `data` and each file in a part of its own.
 */
export class UploadReader {
  constructor(
    private readonly keeper: FileKeeper,
    private readonly tempFolder: string,
    private readonly logger: Logger,
    /** Tests pretend that the disk is full. */
    private readonly space: typeof freeSpace = freeSpace,
  ) {}

  async read(req: Request, res: Response, rules: UploadRules): Promise<UploadedForm> {
    if (!req.is('multipart/form-data')) {
      return new UploadedForm(this.keeper, this.logger, undefined, rules, readJson(req), {});
    }
    if ((await this.space(this.tempFolder)) < KEEP_FREE) {
      throw unavailable(
        'Files can not be stored right now. Please try again later',
        new Error('The disk is almost full'),
      );
    }
    const folder = await mkdtemp(join(this.tempFolder, 'upload-'));
    try {
      await receive(req, res, rules, folder);
      const files = req.files as Record<string, Express.Multer.File[]>;
      return new UploadedForm(this.keeper, this.logger, folder, rules, readFields(req), files);
    } catch (error) {
      await removeFolder(folder, this.logger);
      throw toUploadError(error, rules);
    }
  }
}

/** One received request. Always call `close`, which removes everything that wasn't used. */
export class UploadedForm {
  private readonly changes: Record<string, ReceivedFile | null> = {};
  private readonly kept: StoredUpload[] = [];
  /** Everything except the files. Not checked yet. */
  readonly fields: unknown;

  constructor(
    private readonly keeper: FileKeeper,
    private readonly logger: Logger,
    private readonly folder: string | undefined,
    private readonly rules: UploadRules,
    fields: unknown,
    files: Record<string, Express.Multer.File[]>,
  ) {
    const others = isObject(fields) ? { ...fields } : undefined;
    this.fields = others ?? fields;
    for (const [name, rule] of Object.entries(rules)) {
      const file = files[name]?.[0];
      if (others && name in others) {
        if (others[name] !== null || file) throw invalidField(name, 'Send a file, or null to remove it');
        delete others[name];
        this.changes[name] = null;
      } else if (file) {
        if (file.size > rule.maxMegabytes * MEGABYTE) throw tooLarge(name, rule);
        this.changes[name] = { path: file.path, originalName: file.originalname };
      }
      if (rule.required && !this.changes[name]) throw invalidField(name, 'This field is required');
    }
  }

  /** Checks the files and stores them. Do this last, because it is the most work. */
  async keep(): Promise<Record<string, FileChange>> {
    const result: Record<string, FileChange> = {};
    for (const [name, file] of Object.entries(this.changes)) {
      const rule = this.rules[name];
      if (file && rule && this.folder) {
        const upload = await this.keeper.keep(name, file, rule, this.folder);
        this.kept.push(upload);
        result[name] = upload;
      } else {
        result[name] = null;
      }
    }
    return result;
  }

  async close(): Promise<void> {
    if (this.folder) await removeFolder(this.folder, this.logger);
    await this.keeper.discardUnused(this.kept);
  }
}

function receive(req: Request, res: Response, rules: UploadRules, folder: string): Promise<void> {
  const names = Object.keys(rules);
  const parse = multer({
    dest: folder,
    // Browsers and phones send file names as UTF-8. The default garbles names with ñ.
    defParamCharset: 'utf8',
    limits: {
      fileSize: Math.max(...Object.values(rules).map((rule) => rule.maxMegabytes)) * MEGABYTE,
      files: names.length,
      fields: 1,
      fieldNameSize: 100,
      fieldSize: 100 * 1024,
      parts: names.length + 1,
      headerPairs: 20,
    },
  }).fields(names.map((name) => ({ name, maxCount: 1 })));
  return new Promise((resolve, reject) => {
    parse(req, res, (error: unknown) => {
      if (error) reject(error instanceof Error ? error : new Error('The form could not be read'));
      else resolve();
    });
  });
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The JSON from the part `data`. */
function readFields(req: Request): unknown {
  const { data, ...others } = { ...(req.body as Record<string, unknown>) };
  if (data === undefined && Object.keys(others).length === 0) return {};
  if (typeof data !== 'string') throw notAForm();
  try {
    return JSON.parse(data) as unknown;
  } catch (error) {
    throw badRequest('INVALID_JSON', 'The part "data" is not valid JSON', { cause: error });
  }
}

const notAForm = (cause?: unknown) =>
  badRequest('INVALID_FORM', 'Send the fields as JSON in a part called "data", and each file in a part of its own', {
    cause,
  });

const tooLarge = (field: string, { maxMegabytes }: Pick<UploadRule, 'maxMegabytes'>) =>
  new AppError(413, 'FILE_TOO_LARGE', 'The file is too large', {
    fields: [{ field, message: `The file can be at most ${maxMegabytes} MB` }],
  });

function toUploadError(error: unknown, rules: UploadRules): unknown {
  if (error instanceof AppError) return error;
  if (error instanceof MulterError) {
    const field = error.field ?? 'data';
    const rule = rules[field];
    if (error.code === 'LIMIT_FILE_SIZE') return rule ? tooLarge(field, rule) : notAForm(error);
    if (error.code === 'LIMIT_UNEXPECTED_FILE') return invalidField(field, 'This field is not allowed');
    if (error.code === 'LIMIT_FIELD_VALUE') return new AppError(413, 'BODY_TOO_LARGE', 'The request body is too large');
    return notAForm(error);
  }
  // Problems with the server's own disk are ours. Everything else is a form that was cut off or is malformed.
  return (error as NodeJS.ErrnoException).syscall ? error : notAForm(error);
}

async function removeFolder(folder: string, logger: Logger): Promise<void> {
  // The nightly cleanup tries again.
  await rm(folder, { recursive: true, force: true, maxRetries: 5 }).catch((error: unknown) => {
    logger.warn({ err: error }, 'Temporary files were not removed');
  });
}
