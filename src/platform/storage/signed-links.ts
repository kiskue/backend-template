import { deriveKey, hmac, safeEqual } from '../crypto.js';
import { forbidden } from '../errors.js';
import { LINK_MS, linkStart } from './storage.js';

/**
 * Addresses that open one file without a login, so `<img src="...">` works. The signature covers the file,
 * the time and the download name, so nobody can change any of them.
 */
export class SignedLinks {
  private readonly key: Buffer;

  constructor(
    secret: string,
    private readonly baseUrl: string,
  ) {
    this.key = deriveKey(secret, 'file-link');
  }

  make(name: string, downloadAs = '', now = Date.now()): string {
    const expires = String((linkStart(now).getTime() + LINK_MS) / 1000);
    const query = new URLSearchParams({ expires, signature: this.sign(name, expires, downloadAs) });
    if (downloadAs) query.set('as', downloadAs);
    return `${this.baseUrl}/${name}?${query.toString()}`;
  }

  /** Throws unless this link was made here, wasn't changed, and still works. */
  check(name: string, query: Record<string, unknown>, now = Date.now()): { downloadAs: string; expiresAt: Date } {
    const { expires, signature, as: downloadAs = '' } = query;
    if (typeof expires !== 'string' || typeof signature !== 'string' || typeof downloadAs !== 'string') {
      throw notValid();
    }
    if (!safeEqual(this.sign(name, expires, downloadAs), signature)) throw notValid();
    const expiresAt = new Date(Number(expires) * 1000);
    if (expiresAt.getTime() <= now) throw forbidden('LINK_EXPIRED', 'This link has expired. Load the page again');
    return { downloadAs, expiresAt };
  }

  private sign(...parts: string[]): string {
    return hmac(this.key, JSON.stringify(parts)).toString('base64url');
  }
}

const notValid = () => forbidden('LINK_NOT_VALID', 'This link is not valid');
