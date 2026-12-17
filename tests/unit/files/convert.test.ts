import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { documentType, toWebp } from '../../../src/modules/files/convert.js';
import { hugePng, newOffice, oldOffice, pdf, photo, zip } from '../../support/files.js';

let folder: string;
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'convert-'));
});
afterAll(() => rm(folder, { recursive: true, force: true }));

async function saved(name: string, contents: Buffer | string): Promise<string> {
  const path = join(folder, name);
  await writeFile(path, contents);
  return path;
}

describe('images', () => {
  it('lose the place where they were taken, and everything else that is not the picture [ISO 5.34]', async () => {
    const original = await photo();
    expect((await sharp(original).metadata()).exif).toBeDefined();
    const { data } = await toWebp(await saved('photo.jpg', original));
    const { format, exif, xmp, icc, orientation } = await sharp(data).metadata();
    expect({ format, exif, xmp, icc, orientation }).toEqual({ format: 'webp' });
  });

  it('are turned upright when the phone was held sideways', async () => {
    const { width, height } = await toWebp(await saved('turned.jpg', await photo({ orientation: 6 })));
    expect([width, height]).toEqual([200, 400]);
  });

  it('are made smaller when they are wider than a screen, and never larger', async () => {
    const large = await toWebp(await saved('large.jpg', await photo({ width: 4096, height: 1024 })));
    expect([large.width, large.height]).toEqual([2048, 512]);
    const small = await toWebp(await saved('small.jpg', await photo({ width: 20, height: 10 })));
    expect([small.width, small.height]).toEqual([20, 10]);
  });

  it.each(['jpeg', 'png', 'webp', 'avif'] as const)('can be %s, whatever the name says', async (format) => {
    const { width } = await toWebp(await saved(`${format}.txt`, await photo({ format })));
    expect(width).toBe(400);
  });

  it.each([
    ['a web page', '<!DOCTYPE html><html><script>alert(1)</script></html>'],
    ['a drawing with code in it', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
    ['a document', pdf()],
    ['an empty file', ''],
  ])('can not be %s that is called photo.jpg [ISO 8.7]', async (_what, contents) => {
    await expect(toWebp(await saved('photo.jpg', contents))).rejects.toThrow('Send a JPEG, PNG, WebP or AVIF image');
  });

  it('are refused before they can fill the memory [ISO 8.6]', async () => {
    const before = process.memoryUsage().rss;
    await expect(toWebp(await saved('huge.png', hugePng()))).rejects.toThrow('This image has too many pixels');
    expect(process.memoryUsage().rss - before).toBeLessThan(200 * 1024 * 1024);
  });

  it('are refused when part of the file is missing', async () => {
    const half = await photo({ width: 800, height: 800 });
    const path = await saved('half.jpg', half.subarray(0, half.length - 400));
    await expect(toWebp(path)).rejects.toThrow('This image is damaged');
  });
});

describe('documents', () => {
  it.each([
    ['pdf', pdf()],
    ['pptx', newOffice('presentationml.presentation')],
    ['ppt', oldOffice('PowerPoint Document')],
  ])('can be a %s, whatever the name says', async (type, contents) => {
    expect(await documentType(await saved('something.exe', contents))).toBe(type);
  });

  it.each([
    ['a new Word file', newOffice('wordprocessingml.document')],
    ['an old Word file', oldOffice('WordDocument')],
    ['a zip file', zip({ 'run.exe': 'MZ' })],
    ['a program', Buffer.from('MZ\x90\x00 This program')],
    ['a web page', '<html>%PDF-1.7</html>'],
    ['an empty file', ''],
  ])('can not be %s that is called slides.pdf [ISO 8.7]', async (_what, contents) => {
    await expect(documentType(await saved('slides.pdf', contents))).rejects.toThrow('Send a PDF, PPT or PPTX file');
  });
});
