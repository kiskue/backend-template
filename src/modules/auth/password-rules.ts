import { createHash } from 'node:crypto';
import { invalidField } from '../../platform/errors.js';
import { type Fetch, HttpClient } from '../../platform/http-client.js';
import type { Logger } from '../../platform/logging/logger.js';

const MAX_LENGTH = 128;
const ROWS = ['abcdefghijklmnopqrstuvwxyz', '01234567890', 'qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
const LEAK_CHECK = 'https://api.pwnedpasswords.com';
/** People build longer passwords around these. The leak check knows many more, but is not always there. */
const COMMON = [
  ...['password', 'passw0rd', 'p@ssword', 'p@ssw0rd', 'administrator', 'admin', 'welcome', 'letmein', 'changeme'],
  ...['iloveyou', 'secret', 'login', 'master', 'qwerty', 'default', 'sunshine', 'princess', 'football', 'basketball'],
  ...['monkey', 'dragon', 'superman', 'batman', 'pokemon', 'trustno1', 'abc', '123', 'test', 'guest', 'user'],
];

export interface PasswordRulesOptions {
  minLength: number;
  leakCheck: boolean;
  logger: Logger;
  fetch?: Fetch | undefined;
}

/**
 * Follows NIST SP 800-63B-4: long passwords, checked against known bad ones, without rules about
 * capitals or symbols and without forced changes.
 */
export class PasswordRules {
  private readonly leaks: HttpClient;

  constructor(private readonly options: PasswordRulesOptions) {
    this.leaks = new HttpClient({
      baseUrl: LEAK_CHECK,
      headers: { 'Add-Padding': 'true', 'User-Agent': 'password-check' },
      timeoutMs: 2500,
      fetch: options.fetch,
    });
  }

  /** Throws a validation error for `field`. `known` is what others can know, such as the email address. */
  async check(password: string, known: string[], field = 'password'): Promise<void> {
    const problem = this.problemWith(password.normalize('NFKC'), known) ?? (await this.leakProblem(password));
    if (problem) throw invalidField(field, problem);
  }

  private problemWith(password: string, known: string[]): string | undefined {
    const length = [...password].length;
    if (length < this.options.minLength) {
      return `Use at least ${this.options.minLength} characters. A short sentence works well`;
    }
    if (length > MAX_LENGTH) return `Use at most ${MAX_LENGTH} characters`;
    const easy = isEasy(password.toLowerCase(), [...known, ...COMMON]);
    return easy ? 'This password is too easy to guess' : undefined;
  }

  /** Only the first 5 characters of the hash leave the server, so the service never learns the password. */
  private async leakProblem(password: string): Promise<string | undefined> {
    if (!this.options.leakCheck) return undefined;
    const hash = createHash('sha1').update(password).digest('hex').toUpperCase();
    try {
      const { status, text } = await this.leaks.send({ path: `/range/${hash.slice(0, 5)}` });
      if (status !== 200) throw new Error(`The leak check answered ${status}`);
      const found = text.split(/\r?\n/).some((line) => line.startsWith(`${hash.slice(5)}:`) && !line.endsWith(':0'));
      return found ? 'This password was part of a data leak somewhere. Choose another one' : undefined;
    } catch (error) {
      // People must still be able to set a password when that service is down.
      this.options.logger.warn({ err: error }, 'Password leak check not available');
      return undefined;
    }
  }
}

function isEasy(password: string, known: string[]): boolean {
  if (new Set(password).size < 5) return true;
  if (/^(.{1,12}?)\1+$/.test(password)) return true;
  const pairs = [...password].slice(1).filter((char, index) => areNeighbours(password[index] ?? '', char)).length;
  if (pairs / (password.length - 1) > 0.65) return true;
  return withoutKnownWords(password, known).length < 5;
}

/** "a" and "b", "9" and "8", or keys next to each other. */
const areNeighbours = (a: string, b: string) => ROWS.some((row) => row.includes(a + b) || row.includes(b + a));

/** What is left without common words, the person's email and name, the app's name, digits and symbols. */
function withoutKnownWords(password: string, known: string[]): string {
  const words = known
    .flatMap((text) => [text, ...text.split(/[^\p{L}\p{N}]+/u)])
    .map((word) => word.toLowerCase())
    .filter((word) => word.length >= 3)
    .sort((a, b) => b.length - a.length);
  const rest = words.reduce((text, word) => text.replaceAll(word, ''), password);
  return rest === password ? password : rest.replace(/[^\p{L}]/gu, '');
}
