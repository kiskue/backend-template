import type { RequestHandler } from 'express';
import { notFound } from '../platform/errors.js';
import { addressKey, type Limit, type RateLimiter } from '../platform/security/rate-limiter.js';
import type { DiskStorage } from '../platform/storage/disk-storage.js';
import { extensionOf, FILE_TYPES } from '../platform/storage/storage.js';

/** A page can show many images at once. */
const PER_ADDRESS: Limit = { name: 'files', max: 3000, windowSeconds: 60, whenUnavailable: 'allow' };

/**
 * Opens a file that is stored on this server. There is no login here: the signed address is the permission,
 * and the API only gives it to people who may see the record. With S3, links don't come here at all.
 */
export function openFile(storage: DiskStorage, limiter: RateLimiter): RequestHandler<{ name: string }> {
  return async (req, res) => {
    await limiter.consume(PER_ADDRESS, addressKey(req.ip));
    const { name } = req.params;
    const { downloadAs, expiresAt } = storage.links.check(name, req.query);
    const path = storage.pathOf(name);
    const seconds = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
    if (downloadAs) res.attachment(downloadAs);
    // After `attachment`, which takes the type from the name that the sender gave it.
    res.type(FILE_TYPES[extensionOf(name)]);
    res.set({
      'Cache-Control': `private, max-age=${seconds}, immutable`,
      // Web front ends on other addresses show these images.
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox",
    });
    await new Promise<void>((resolve, reject) => {
      // The name was checked, so a dot can only be in the folders above, such as /home/app/.data
      res.sendFile(path, { cacheControl: false, dotfiles: 'allow' }, (error?: NodeJS.ErrnoException) => {
        // The visitor closed the page before the file was complete.
        if (!error || error.code === 'ECONNABORTED' || error.code === 'ECONNRESET') resolve();
        else reject(error.code === 'ENOENT' ? notFound('File') : error);
      });
    });
  };
}
