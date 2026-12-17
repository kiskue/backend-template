import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpClient, type HttpClientOptions } from '../../../src/platform/http-client.js';

let server: Server;
let baseUrl: string;
let answer: RequestListener;
beforeAll(async () => {
  server = createServer((req, res) => answer(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

const client = (options: Partial<HttpClientOptions> = {}) => new HttpClient({ baseUrl, ...options });

describe('a call to another system', () => {
  it('sends JSON with the headers of the client and of the call', async () => {
    answer = (req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (part: Buffer) => parts.push(part));
      req.on('end', () => {
        const { authorization, 'x-call': call, 'content-type': type } = req.headers;
        res.statusCode = 201;
        res.end(JSON.stringify([req.method, req.url, authorization, call, type, Buffer.concat(parts).toString()]));
      });
    };
    const { status, json } = await client({ headers: { Authorization: 'Bearer key' } }).send({
      method: 'POST',
      path: '/v1/things?x=1',
      headers: { 'X-Call': 'yes' },
      body: { name: 'Niña' },
    });
    expect(status).toBe(201);
    expect(json()).toEqual(['POST', '/v1/things?x=1', 'Bearer key', 'yes', 'application/json', '{"name":"Niña"}']);
  });

  it('gives back every answer, also an error page', async () => {
    answer = (_req, res) => void res.writeHead(500).end('<h1>Sorry</h1>');
    const { status, text, json } = await client().send({ path: '/' });
    expect([status, text]).toEqual([500, '<h1>Sorry</h1>']);
    expect(json).toThrow(SyntaxError);
  });

  it('never leaves its own server [ISO 8.26]', async () => {
    answer = (_req, res) => void res.writeHead(302, { Location: 'http://169.254.169.254/latest' }).end();
    await expect(client().send({ path: '/' })).rejects.toThrow('fetch failed');
    for (const path of ['//evil.test/x', 'https://evil.test/x', '\\\\evil.test', 'http://127.0.0.1.evil.test/x']) {
      await expect(client().send({ path }), path).rejects.toThrow(`This client only calls ${baseUrl}`);
    }
  });

  it('gives up when it takes too long, also when only the end is missing', async () => {
    answer = (_req, res) => void res.writeHead(200).write('half');
    await expect(client({ timeoutMs: 200 }).send({ path: '/' })).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('refuses an answer that is too large', async () => {
    answer = (_req, res) => void res.end('x'.repeat(2000));
    await expect(client({ maxBytes: 1000 }).send({ path: '/' })).rejects.toThrow('more than 1000 bytes');
  });
});
