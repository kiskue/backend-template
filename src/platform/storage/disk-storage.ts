import { mkdir, open, opendir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { notFound } from '../errors.js';
import type { SignedLinks } from './signed-links.js';
import { isFileName, type LinkOptions, type Storage, type StoredObject } from './storage.js';

/** Files in a folder on this server. With more than one API server, use S3 instead. */
export class DiskStorage implements Storage {
  constructor(
    private readonly folder: string,
    readonly links: SignedLinks,
  ) {}

  /** In 256 subfolders, because some programs get slow with many thousands of files in one. */
  pathOf(name: string): string {
    if (!isFileName(name)) throw notFound('File');
    return join(this.folder, name.slice(0, 2), name);
  }

  async save(name: string, path: string): Promise<void> {
    const target = this.pathOf(name);
    const folder = dirname(target);
    await mkdir(folder, { recursive: true });
    // After a power cut, the database must not name a file that never reached the disk.
    await flush(path, 'r+');
    await rename(path, target);
    if (process.platform !== 'win32') await flush(folder, 'r');
  }

  async open(name: string): Promise<Readable> {
    const file = await open(this.pathOf(name), 'r').catch((error: NodeJS.ErrnoException) => {
      throw error.code === 'ENOENT' ? notFound('File') : error;
    });
    return file.createReadStream();
  }

  async remove(name: string): Promise<void> {
    await rm(this.pathOf(name), { force: true, maxRetries: 3 });
  }

  link(name: string, { downloadAs }: LinkOptions = {}): Promise<string> {
    return Promise.resolve(this.links.make(name, downloadAs));
  }

  async *list(): AsyncGenerator<StoredObject> {
    for await (const folder of await opendir(this.folder)) {
      if (!folder.isDirectory()) continue;
      for await (const { name } of await opendir(join(this.folder, folder.name))) {
        if (!isFileName(name)) continue;
        const details = await stat(this.pathOf(name)).catch(() => undefined);
        if (details) yield { name, savedAt: details.mtime };
      }
    }
  }
}

async function flush(path: string, flags: 'r' | 'r+'): Promise<void> {
  const handle = await open(path, flags);
  await handle.sync().finally(() => handle.close());
}
