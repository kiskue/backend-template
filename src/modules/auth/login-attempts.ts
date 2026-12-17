import { sha256Hex } from '../../platform/crypto.js';
import { getContext } from '../../platform/context.js';
import { addressKey, type Limit, type RateLimiter } from '../../platform/security/rate-limiter.js';
import { ACCOUNT, ACCOUNT_AND_ADDRESS, ADDRESS, SIGN_INS } from './limits.js';

/**
 * Counts attempts before the password is checked. Otherwise a thousand attempts sent at the same moment
 * would all get through before the first one is counted.
 */
export class LoginAttempts {
  constructor(private readonly limiter: RateLimiter) {}

  /** `onBlocked` runs once per limit and window, not for every refused attempt. */
  async count(email: string, onBlocked: (limit: Limit) => Promise<void>): Promise<void> {
    for (const [limit, key] of this.keys(email)) await this.limiter.consume(limit, key, () => onBlocked(limit));
  }

  /** The password was right, so this attempt doesn't count for the limits that other people share. */
  async succeeded(email: string): Promise<void> {
    const [pair, ...shared] = this.keys(email);
    if (pair) await this.limiter.reset(...pair);
    for (const key of shared) await this.limiter.refund(...key);
    await this.limiter.consume(SIGN_INS, sha256Hex(email));
  }

  /** After a new password, so nobody has to wait because of earlier mistakes. */
  async forget(email: string): Promise<void> {
    const [pair, account] = this.keys(email);
    if (pair) await this.limiter.reset(...pair);
    if (account) await this.limiter.reset(...account);
  }

  private keys(email: string): [Limit, string][] {
    const address = addressKey(getContext().ip);
    const account = sha256Hex(email);
    return [
      [ACCOUNT_AND_ADDRESS, `${account}:${address}`],
      [ACCOUNT, account],
      [ADDRESS, address],
    ];
  }
}
