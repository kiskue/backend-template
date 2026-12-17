import { z } from 'zod';
import { hmac, safeEqual } from '../../platform/crypto.js';
import { type Fetch, type HttpAnswer, HttpClient } from '../../platform/http-client.js';

/** Doc Render waits up to 25 seconds for a conversion before it answers. */
const TIMEOUT_MS = 35_000;

/** What can be wrong with a file. Sending the same file again gives the same answer. */
export const FILE_PROBLEMS = {
  FILE_TOO_LARGE: 'This file is larger than 50 MB',
  UNSUPPORTED_TYPE: 'This is not a PDF, PPT or PPTX file',
  ENCRYPTED_PDF: 'This PDF has a password or another protection. Remove that and send it again',
  CORRUPTED_FILE: 'This file is damaged',
  NO_PAGES: 'This file has no pages',
  TOO_MANY_PAGES: 'This file has more than 300 pages',
  CONVERSION_FAILED: 'This file could not be turned into slides',
  CONVERSION_TIMEOUT: 'This file took too long to turn into slides',
} as const;
export type FileProblem = keyof typeof FILE_PROBLEMS;
/** A conversion can also fail because of these. Then the file itself may be fine. */
const NOT_THE_FILE = new Set(['DOWNLOAD_FAILED', 'HOST_NOT_ALLOWED', 'INSUFFICIENT_STORAGE']);

const conversionId = z.string().regex(/^[0-9a-f]{64}$/);
const address = z.url({ protocol: /^https?$/ });
const conversionSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('processing'), id: conversionId }),
  z.object({
    status: z.literal('ready'),
    id: conversionId,
    expiresIn: z.int().positive(),
    pdf: z.object({ url: address }),
    slides: z.array(z.object({ index: z.int(), url: address })),
  }),
  z.object({ status: z.literal('failed'), id: conversionId, error: z.object({ code: z.string() }) }),
]);
const answerSchema = z.object({ data: conversionSchema });
const errorSchema = z.object({ code: z.string() });

export type Conversion =
  | Extract<z.output<typeof conversionSchema>, { status: 'processing' | 'ready' }>
  | { status: 'failed'; problem: FileProblem }
  /** It is not there any more, or never had the file. Converting again can work. */
  | { status: 'lost'; code: string };
export type ReadyConversion = Extract<Conversion, { status: 'ready' }>;

/** It could not help right now, for example because it is down, too busy, or doesn't know our key. */
export class DocRenderError extends Error {
  override readonly name = 'DocRenderError';
  constructor(
    readonly code: string,
    /** Only when we asked too often. */
    readonly retryAfterMs?: number,
  ) {
    super(`Doc Render answered ${code}`);
  }
}

export interface DocRenderOptions {
  baseUrl: string;
  apiKey: string;
  webhookSecret: string | undefined;
  /** Where it reports that a conversion is done. It only calls public addresses. */
  callbackUrl: string | undefined;
  fetch?: Fetch | undefined;
}

/** Talks to the Doc Render API, which turns a PDF, PPT or PPTX into images. */
export class DocRenderClient {
  private readonly http: HttpClient;

  constructor(private readonly options: DocRenderOptions) {
    this.http = new HttpClient({
      baseUrl: options.baseUrl,
      // It refuses calls without a user agent, or with a word such as "bot" in it. So never use the app's name.
      headers: { 'x-api-key': options.apiKey, 'User-Agent': 'backend/1.0' },
      timeoutMs: TIMEOUT_MS,
      fetch: options.fetch,
    });
  }

  /** `file` is an address where it can download the file right now. */
  async convert(file: string): Promise<Conversion> {
    const { callbackUrl } = this.options;
    const body = { file, ...(callbackUrl ? { callbackUrl } : {}) };
    const answer = await this.http.send({ method: 'POST', path: '/v1/convert', body });
    if (answer.status === 200 || answer.status === 202) return read(answer);
    const { code } = errorOf(answer);
    if (isFileProblem(code)) return { status: 'failed', problem: code };
    throw toError(answer);
  }

  /** Gives fresh links. It deletes a conversion when nobody looked at it for 24 hours. */
  async find(id: string): Promise<Conversion> {
    const answer = await this.http.send({ path: `/v1/conversions/${id}` });
    if (answer.status === 200) return read(answer);
    const { code } = errorOf(answer);
    if (code === 'NOT_FOUND_OR_EXPIRED') return { status: 'lost', code };
    throw toError(answer);
  }

  /** Checks the signature against the body exactly as it arrived. Returns the ID of the conversion. */
  readWebhook(body: Buffer, signature: string | undefined): string {
    const { webhookSecret } = this.options;
    const [, given] = /^sha256=([0-9a-f]{64})$/.exec(signature ?? '') ?? [];
    if (!webhookSecret || !given || !safeEqual(hmac(webhookSecret, body), Buffer.from(given, 'hex'))) {
      throw new Error('The signature is wrong');
    }
    return z.object({ id: conversionId }).parse(JSON.parse(body.toString('utf8'))).id;
  }
}

function read(answer: HttpAnswer): Conversion {
  const { data } = answerSchema.parse(answer.json());
  if (data.status !== 'failed') return data;
  const { code } = data.error;
  if (NOT_THE_FILE.has(code)) return { status: 'lost', code };
  return { status: 'failed', problem: isFileProblem(code) ? code : 'CONVERSION_FAILED' };
}

const isFileProblem = (code: string): code is FileProblem => code in FILE_PROBLEMS;

function errorOf(answer: HttpAnswer): { code: string } {
  try {
    return errorSchema.parse(answer.json());
  } catch {
    // Not from Doc Render itself, but for example from a proxy in front of it.
    return { code: `HTTP ${answer.status}` };
  }
}

function toError(answer: HttpAnswer): DocRenderError {
  const seconds = Number(answer.headers.get('retry-after')) || 60;
  return new DocRenderError(errorOf(answer).code, answer.status === 429 ? seconds * 1000 : undefined);
}
