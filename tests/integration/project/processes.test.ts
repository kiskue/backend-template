import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApi, type TestApi } from '../../support/api.js';
import { until } from '../../support/jobs.js';
import { connect } from '../../support/sockets.js';

let api: TestApi;
beforeAll(async () => {
  api = await createTestApi();
});
afterAll(() => api.stop());

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  return port;
}

/** Starts a real process the way PM2 does: it says when it is ready, and is told when to stop. */
async function start(file: string, env: Record<string, string> = {}) {
  const child = fork(file, {
    execArgv: ['--import', 'tsx'],
    env: { ...process.env, ...api.app.env, LOG_LEVEL: 'info', ...env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream?.on('data', (text) => (output += String(text)));
  const ended = once(child, 'exit') as Promise<[code: number | null]>;
  const first = await Promise.race([once(child, 'message'), ended]);
  if (first[0] !== 'ready') throw new Error(`${file} did not start:\n${output}`);
  return {
    output: () => output,
    async stop(): Promise<{ code: number | null; seconds: number }> {
      const asked = Date.now();
      child.send('shutdown');
      const [code] = await ended;
      return { code, seconds: (Date.now() - asked) / 1000 };
    },
  };
}

// Loading all source files takes a few seconds, and much longer on a busy PC.
describe('the real processes', { timeout: 180_000 }, () => {
  it('API: answers, keeps sockets open, and stops at once although one is open', async () => {
    const port = String(await freePort());
    const process = await start('src/main-api.ts', { PORT: port });
    const url = `http://127.0.0.1:${port}`;
    expect((await fetch(`${url}/health/live`)).status).toBe(200);

    const { tokens } = await api.phone(await api.person());
    const socket = await connect(url, { token: tokens.accessToken });
    let reason = '';
    socket.on('disconnect', (why) => (reason = why));
    const { code, seconds } = await process.stop();
    expect({ code, quick: seconds < 15 }, process.output()).toEqual({ code: 0, quick: true });
    // With this reason an app connects again by itself, to the process that took over.
    expect(reason).toBe('transport close');
  });

  it('API: has no sockets with REALTIME=off', async () => {
    const port = String(await freePort());
    const process = await start('src/main-api.ts', { PORT: port, REALTIME: 'off' });
    const { tokens } = await api.phone(await api.person());
    await expect(connect(`http://127.0.0.1:${port}`, { token: tokens.accessToken })).rejects.toThrow();
    expect((await process.stop()).code).toBe(0);
  });

  it('worker: reports that it is alive and stops cleanly', async () => {
    const process = await start('src/main-worker.ts');
    await until(async () => (await api.container.checks.worker()).here !== null, 'the worker reported itself');
    expect(await process.stop(), process.output()).toMatchObject({ code: 0 });
  });
});
