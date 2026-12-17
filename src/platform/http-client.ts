export type Fetch = typeof fetch;

export interface HttpClientOptions {
  /** Every call goes to this server. */
  baseUrl: string;
  /** Sent with every call, such as the API key. */
  headers?: Record<string, string>;
  /** For one whole call, from connecting to the last byte. */
  timeoutMs?: number;
  maxBytes?: number;
  fetch?: Fetch | undefined;
}

export interface HttpCall {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  headers?: Record<string, string>;
  /** Sent as JSON. */
  body?: object;
}

export interface HttpAnswer {
  status: number;
  headers: Headers;
  text: string;
  json: () => unknown;
}

/**
 * The only way to call another system. One client can reach one server, so nothing that a person types can
 * send a request somewhere else, such as into your own network. It never tries again by itself: do such
 * calls in a job, which does.
 */
export class HttpClient {
  private readonly origin: string;

  constructor(private readonly options: HttpClientOptions) {
    this.origin = new URL(options.baseUrl).origin;
  }

  /** Every answer is returned, also a 404 or a 500. It only throws when no complete answer came. */
  async send({ method = 'GET', path, headers = {}, body }: HttpCall): Promise<HttpAnswer> {
    const { baseUrl, timeoutMs = 10_000, maxBytes = 1_000_000 } = this.options;
    const url = new URL(path, baseUrl);
    if (url.origin !== this.origin) throw new Error(`This client only calls ${this.origin}`);
    const response = await (this.options.fetch ?? fetch)(url, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...this.options.headers, ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await readText(response, maxBytes);
    return { status: response.status, headers: response.headers, text, json: () => JSON.parse(text) as unknown };
  }
}

async function readText(response: Response, maxBytes: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > maxBytes) throw new Error(`The answer has more than ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
