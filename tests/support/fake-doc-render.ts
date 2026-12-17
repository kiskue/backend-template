import { createHash, createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

interface Saved {
  status: 'processing' | 'ready' | 'failed';
  code?: string;
}
interface Special {
  status: number;
  code: string;
  headers?: Record<string, string>;
}

/** Answers like the Doc Render API, as its integration guide describes it. */
export async function startFakeDocRender() {
  const apiKey = 'drk_for-tests';
  const webhookSecret = 'secret-for-tests';
  const saved = new Map<string, Saved>();
  const calls: { call: string; headers: IncomingMessage['headers']; body: { file?: string } }[] = [];
  const special: Special[] = [];
  const fake = {
    /** How far the next file is when the first answer comes. */
    next: 'ready' as 'ready' | 'processing',
    expiresIn: 21_600,
    /** Answers wait for this. */
    pause: undefined as Promise<void> | undefined,
  };
  let links = 0;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as { file?: string };
      calls.push({ call: `${req.method} ${req.url?.replace(/[0-9a-f]{64}/, 'ID')}`, headers: req.headers, body });
      void Promise.resolve(fake.pause).then(() => answer(req, res, body));
    });
  });

  function answer(req: IncomingMessage, res: ServerResponse, body: { file?: string }): void {
    const refuse = (status: number, code: string, headers: Record<string, string> = {}) =>
      send(res, status, { success: false, message: 'For people', code, error: {} }, headers);
    const agent = req.headers['user-agent'];
    if (!agent) return refuse(403, 'NO_USER_AGENT');
    if (/bot|crawler|spider|scraper/i.test(agent)) return refuse(403, 'BOT_BLOCKED');
    if (!req.headers['x-api-key']) return refuse(401, 'UNAUTHORIZED');
    if (req.headers['x-api-key'] !== apiKey) return refuse(403, 'FORBIDDEN');
    const now = special.shift();
    if (now) return refuse(now.status, now.code, now.headers);

    if (req.method === 'POST' && req.url === '/v1/convert') {
      if (!body.file) return refuse(400, 'VALIDATION_FAILED');
      const id = createHash('sha256').update(body.file).digest('hex');
      saved.set(id, { status: fake.next });
      return show(res, id, 202);
    }
    const id = /^\/v1\/conversions\/([0-9a-f]{64})$/.exec(req.url ?? '')?.[1] ?? '';
    if (!saved.has(id)) return refuse(404, 'NOT_FOUND_OR_EXPIRED');
    show(res, id, 200);
  }

  function show(res: ServerResponse, id: string, whileBusy: number): void {
    const { status, code } = saved.get(id) ?? { status: 'processing' };
    if (status === 'processing') return send(res, whileBusy, { success: true, message: 'x', data: { id, status } });
    if (status === 'failed') {
      const data = { id, status, error: { code, message: 'For people' } };
      return send(res, 200, { success: true, message: 'x', data });
    }
    links += 1;
    const urlOf = (file: string) => `https://slides.test/files/${id}/${file}?exp=1&sig=${links}`;
    send(res, 200, {
      success: true,
      message: 'Conversion ready',
      data: {
        id,
        status,
        sourceType: 'pptx',
        format: 'png',
        slideCount: 2,
        expiresIn: fake.expiresIn,
        pdf: { url: urlOf('deck.pdf'), api: `/v1/conversions/${id}/pdf` },
        slides: [1, 2].map((index) => ({ index, url: urlOf(`slide-${index}.png`), api: 'x' })),
      },
    });
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return Object.assign(fake, {
    calls,
    env: {
      DOC_RENDER_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      DOC_RENDER_API_KEY: apiKey,
      DOC_RENDER_WEBHOOK_SECRET: webhookSecret,
    },
    /** The next call gets this answer instead. */
    answerOnce: (status: number, code: string, headers?: Record<string, string>) =>
      void special.push({ status, code, ...(headers ? { headers } : {}) }),
    /** Changes what it knows about a conversion. Without a status, it has deleted it. */
    set: (id: string, value?: Saved) => void (value ? saved.set(id, value) : saved.delete(id)),
    sign: (body: string) => `sha256=${createHmac('sha256', webhookSecret).update(body).digest('hex')}`,
    stop: () => new Promise((resolve) => server.close(resolve)),
  });
}

export type FakeDocRender = Awaited<ReturnType<typeof startFakeDocRender>>;

function send(res: ServerResponse, status: number, body: object, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body));
}
