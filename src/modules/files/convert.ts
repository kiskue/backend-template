import { readFile, stat } from 'node:fs/promises';
import { fileTypeFromFile } from 'file-type';
import sharp from 'sharp';
import type { Extension } from '../../platform/storage/storage.js';

/** Enough for photos of 50 megapixels. Larger ones can fill the memory, however small the file is. */
const MAX_PIXELS = 64_000_000;
const MAX_SIDE = 2048;
const IMAGE_TYPES: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif']);

// Each file is read once, so there is nothing to remember. It would also keep the files open.
sharp.cache(false);

/** The reason is shown to the person who sent the file. */
export class RefusedFile extends Error {}

/**
 * Makes a new image from the pixels of the old one. That saves space, turns sideways photos upright, and
 * leaves behind everything else in the file: the place where it was taken, and any hidden code.
 */
export async function toWebp(path: string): Promise<{ data: Buffer; width: number; height: number }> {
  // The name and the type that come with an upload can be anything, so only the contents count.
  const type = await fileTypeFromFile(path);
  if (!type || !IMAGE_TYPES.has(type.mime)) throw new RefusedFile('Send a JPEG, PNG, WebP or AVIF image');
  try {
    const { data, info } = await sharp(path, { limitInputPixels: MAX_PIXELS, failOn: 'error' })
      .autoOrient()
      .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 })
      .timeout({ seconds: 30 })
      .toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
  } catch (error) {
    const tooLarge = error instanceof Error && error.message.includes('pixel limit');
    throw new RefusedFile(tooLarge ? 'This image has too many pixels' : 'This image is damaged', { cause: error });
  }
}

/** What a document really is, whatever its name says. */
export async function documentType(path: string): Promise<Extension> {
  const type = (await stat(path)).size > 0 ? await fileTypeFromFile(path) : undefined;
  if (type?.ext === 'pdf' || type?.ext === 'pptx') return type.ext;
  // The older Word, Excel and PowerPoint files share one format. This name only exists in PowerPoint.
  if (type?.ext === 'cfb' && (await readFile(path)).includes(Buffer.from('PowerPoint Document', 'utf16le'))) {
    return 'ppt';
  }
  throw new RefusedFile('Send a PDF, PPT or PPTX file');
}
