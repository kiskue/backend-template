import { type DataSource, type EntityManager, LessThan, MoreThan } from 'typeorm';
import { randomToken, sha256Hex } from '../../platform/crypto.js';
import { badRequest } from '../../platform/errors.js';
import { type LinkPurpose, OneTimeLink } from './one-time.entity.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// The emails mention these times, see templates.ts.
const VALID_MS: Record<LinkPurpose, number> = {
  'sign-up': DAY,
  invitation: 7 * DAY,
  'reset-password': 30 * MINUTE,
};

const notValid = () =>
  badRequest('LINK_NOT_VALID', 'This link was already used or is too old. Please ask for a new one');

/** Links in emails. Only a hash is stored, so reading the database doesn't give access to an account. */
export class OneTimeLinks {
  constructor(private readonly db: DataSource) {}

  async create(tx: EntityManager, purpose: LinkPurpose, email: string): Promise<string> {
    const token = randomToken();
    const expiresAt = new Date(Date.now() + VALID_MS[purpose]);
    await tx.save(Object.assign(new OneTimeLink(), { purpose, email, tokenHash: sha256Hex(token), expiresAt }));
    return token;
  }

  /** The address a link was sent to. Doesn't use the link up, so a refused password can be corrected. */
  async emailOf(purpose: LinkPurpose, token: string): Promise<string> {
    const link = await this.db.getRepository(OneTimeLink).findOneBy(this.valid(purpose, token));
    if (!link) throw notValid();
    return link.email;
  }

  /** Uses the link up, together with every other link for the same purpose and address. */
  async use(tx: EntityManager, purpose: LinkPurpose, token: string): Promise<string> {
    const where = this.valid(purpose, token);
    const link = await tx.findOne(OneTimeLink, { where, lock: { mode: 'pessimistic_write' } });
    if (!link) throw notValid();
    await this.cancel(tx, purpose, link.email);
    return link.email;
  }

  async cancel(tx: EntityManager, purpose: LinkPurpose, email: string): Promise<void> {
    await tx.delete(OneTimeLink, { purpose, email });
  }

  async removeOld(now = new Date()): Promise<number> {
    const { affected } = await this.db.getRepository(OneTimeLink).delete({ expiresAt: LessThan(now) });
    return affected ?? 0;
  }

  private valid(purpose: LinkPurpose, token: string) {
    return { purpose, tokenHash: sha256Hex(token), expiresAt: MoreThan(new Date()) };
  }
}
