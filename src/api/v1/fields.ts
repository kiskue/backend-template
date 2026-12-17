import { z } from 'zod';
import { MAX_AMOUNT } from '../../platform/money.js';
import { cleanHtml } from '../../platform/security/rich-text.js';

/** Input fields that several endpoints share. */

export const emailField = z.string().trim().toLowerCase().max(254).check(z.email('Enter a valid email address'));

/**
 * One line that a person types, such as a name. Any language, accents and emoji are fine. Refused are
 * control characters, and marks that change the writing direction, which can disguise text.
 */
export const lineOfText = (max: number) =>
  z
    .string()
    .normalize('NFC')
    .trim()
    .min(1, 'This field is required')
    .max(max)
    .regex(/^[^\p{Cc}\u202a-\u202e\u2066-\u2069]*$/u, 'Remove line breaks and hidden characters');

/** HTML with simple layout. Everything that could run code is removed, and the rest is kept. */
export const richText = (max: number) =>
  z
    .string()
    .max(max)
    .transform(cleanHtml)
    .refine((html) => html.length <= max, 'This text is too long');

export const searchField = z.string().trim().min(2).max(100).optional().describe('Start of the name');

/** Whole numbers in the smallest unit of the currency, so 19950 is ₱199.50. */
export const moneyField = z.int().min(0).max(MAX_AMOUNT);

const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));
export const currencyField = z.string().refine((code) => CURRENCIES.has(code), 'Use a currency code such as PHP');

/** Made by `files.image()`. */
export const imageSchema = z.object({
  id: z.uuid().describe('Stays the same as long as the image does, so use it to recognise a saved copy'),
  url: z.url().describe('Opens the image without a login. Works for 10 to 15 minutes, so never store it'),
  width: z.int(),
  height: z.int(),
});

/** Made by `files.document()`. */
export const fileSchema = z.object({
  id: z.uuid(),
  url: z.url().describe('Downloads the file without a login. Works for 10 to 15 minutes, so never store it'),
  name: z.string(),
  size: z.int().describe('In bytes'),
});

/** Made by `slides.of()`. */
export const slidesSchema = z.object({
  status: z.enum(['off', 'waiting', 'ready', 'failed']).describe('off: this server does not make slides'),
  slides: z.array(z.object({ index: z.int(), url: z.url() })).describe('One image for each page'),
  pdfUrl: z.url().nullable(),
  expiresAt: z.date().nullable().describe('Until then the links work. Afterwards ask again'),
  problem: z.object({ code: z.string(), message: z.string() }).nullable().describe('Why it failed'),
});

/** The real rules for new passwords are in PasswordRules. This only stops enormous input. */
export const passwordField = z.string().min(1, 'This field is required').max(1000);

/** From the authenticator app, or a recovery code. */
export const codeField = z.string().trim().min(6).max(30);

export const linkToken = z.string().min(20).max(200).describe('The part after "#token=" in the link');

export const clientField = z
  .enum(['web', 'mobile'])
  .default('web')
  .describe('web: the tokens are only sent as cookies. mobile: the tokens are in the answer');

/** For endpoints that have nothing to return. */
export const nothing = z.null();
