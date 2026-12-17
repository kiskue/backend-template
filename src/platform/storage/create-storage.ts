import { access, constants, mkdir } from 'node:fs/promises';
import type { AppConfig } from '../config/config.js';
import { DiskStorage } from './disk-storage.js';
import { SignedLinks } from './signed-links.js';
import type { Storage } from './storage.js';

/** The storage that the settings ask for. Fails at startup when this server may not write there. */
export async function createStorage({ app, secrets, storage }: AppConfig): Promise<Storage> {
  await prepare(storage.tempFolder);
  if (storage.s3) {
    // This code is large, so it is only loaded when needed.
    const { S3Storage } = await import('./s3-storage.js');
    return new S3Storage(storage.s3);
  }
  await prepare(storage.folder);
  return new DiskStorage(storage.folder, new SignedLinks(secrets.app, `${app.publicUrl}/files`));
}

async function prepare(folder: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  await access(folder, constants.W_OK);
}
