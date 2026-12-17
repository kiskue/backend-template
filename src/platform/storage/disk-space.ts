import { statfs } from 'node:fs/promises';

export const GIGABYTE = 2 ** 30;

/** How many bytes can still be saved on the disk with this folder. */
export async function freeSpace(folder: string): Promise<number> {
  const { bavail, bsize } = await statfs(folder);
  return bavail * bsize;
}
