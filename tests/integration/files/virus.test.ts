import { randomBytes } from 'node:crypto';
import { type AddressInfo, createServer, type Server } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineRoute } from '../../../src/api/define-route.js';
import { V1 } from '../../../src/api/v1/index.js';
import { DOCUMENT } from '../../../src/platform/http/upload.js';
import { type Call, createTestApi, type TestApi } from '../../support/api.js';
import { pdf } from '../../support/files.js';
import { until } from '../../support/jobs.js';

const routes = [
  ...V1.routes,
  defineRoute({
    method: 'post',
    path: '/checked-documents',
    summary: 'Check a document',
    tag: 'Test',
    access: 'signed-in',
    uploads: { file: { ...DOCUMENT, required: true } },
    response: z.unknown(),
    handler: ({ uploads }) => ({ data: uploads.file.size }),
  }),
];

/** Speaks the protocol of ClamAV: pieces with their length in front, and an empty piece at the end. */
function fakeScanner(): { server: Server; received: Buffer[]; answer: (file: Buffer) => string } {
  const scanner = {
    received: [] as Buffer[],
    answer: (file: Buffer) => (file.includes('EICAR') ? 'stream: Eicar-Test-Signature FOUND' : 'stream: OK'),
    server: createServer((socket) => {
      let input = Buffer.alloc(0);
      socket.on('error', () => undefined);
      socket.on('data', (data: Buffer) => {
        input = Buffer.concat([input, data]);
        const pieces: Buffer[] = [];
        let at = 'zINSTREAM\0'.length;
        while (at + 4 <= input.length) {
          const length = input.readUInt32BE(at);
          if (length === 0) {
            const file = Buffer.concat(pieces);
            scanner.received.push(file);
            socket.end(`${scanner.answer(file)}\0`);
            return;
          }
          if (at + 4 + length > input.length) return;
          pieces.push(input.subarray(at + 4, at + 4 + length));
          at += 4 + length;
        }
      });
    }),
  };
  return scanner;
}

const scanner = fakeScanner();
let api: TestApi;
let as: Call;
beforeAll(async () => {
  await new Promise<void>((resolve) => scanner.server.listen(0, '127.0.0.1', resolve));
  const { port } = scanner.server.address() as AddressInfo;
  api = await createTestApi({ CLAMAV_URL: `tcp://127.0.0.1:${port}` }, { versions: [{ name: 'v1', routes }] });
  as = await api.phone(await api.person());
});
afterAll(async () => {
  await api.stop();
  if (scanner.server.listening) await new Promise((resolve) => scanner.server.close(resolve));
});
const send = (contents: Buffer) => as('post', '/checked-documents').attach('file', contents, 'a.pdf');

describe('the virus scan [ISO 8.7]', () => {
  it('sees the whole file, and lets a clean one through', async () => {
    const large = Buffer.concat([pdf(), randomBytes(3_000_000)]);
    const res = await send(large).expect(200);
    expect(res.body).toMatchObject({ data: large.length });
    expect(scanner.received.at(-1)?.equals(large)).toBe(true);
  });

  it('refuses a virus, writes it to the audit trail and sends an alert', async () => {
    const res = await send(pdf('EICAR')).expect(400);
    expect(res.body).toMatchObject({ errors: [{ field: 'file', message: 'This file contains a virus' }] });
    const [entry] = await api.app.history({ action: 'upload.virus-found' });
    expect(entry).toMatchObject({ entity: 'files', details: { virus: 'Eicar-Test-Signature' } });
    expect(entry?.actorId).not.toBeNull();
    await until(() => api.subjectsTo('ops@company.test').length > 0, 'the alert is sent');
    expect(api.subjectsTo('ops@company.test')[0]).toContain('Someone sent a file with a virus');
  });

  it('refuses every document while the scanner gives a strange answer or is down', async () => {
    const { answer } = scanner;
    scanner.answer = () => 'INSTREAM size limit exceeded. ERROR';
    const strange = await send(pdf()).expect(503);
    expect(strange.body).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    scanner.answer = answer;
    await new Promise((resolve) => scanner.server.close(resolve));
    await send(pdf()).expect(503);
    const { storage } = api.container;
    await until(async () => (await storage.list()[Symbol.asyncIterator]().next()).done === true, 'nothing is stored');
  });
});
