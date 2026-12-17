import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { io, type Socket } from 'socket.io-client';
import { API_VERSIONS } from '../../src/api/versions.js';
import type { Container } from '../../src/app/container.js';
import { createHttpApp } from '../../src/app/http-app.js';
import type { ApiVersion } from '../../src/platform/http/versions.js';
import { channelOf } from '../../src/platform/realtime/realtime.js';
import { RealtimeServer, type SocketAuthenticator } from '../../src/platform/realtime/realtime-server.js';
import { until } from './jobs.js';

export interface SocketLogin {
  token?: string;
  cookies?: string;
  origin?: string;
  path?: string;
}

/** Connects as an app does. Throws when the server refuses, with the reason in `data.code`. */
export async function connect(
  url: string,
  { token, cookies, origin, path = '/v1' }: SocketLogin = {},
): Promise<Socket> {
  const socket = io(url + path, {
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
    auth: token ? { token } : {},
    extraHeaders: { ...(origin ? { origin } : {}), ...(cookies ? { cookie: cookies } : {}) },
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve).once('connect_error', reject);
  });
  return socket;
}

/** One API process that really listens, because a socket needs a connection that stays open. */
export async function startApi(
  container: Container,
  versions: readonly ApiVersion<Container>[] = API_VERSIONS,
  auth: SocketAuthenticator = container.auth,
) {
  const { config, redis } = container;
  const listeners = async () => Number((await redis.pubsub('NUMSUB', channelOf(config)))[1]);
  const before = await listeners();
  const parts = { ...container, auth, services: container, versions };
  const app = createHttpApp({ ...parts, publicKeys: () => container.keys.jwks() });
  const server = createServer(app);
  const realtime = new RealtimeServer({ ...parts, app, server });
  await new Promise<void>((resolve) => void server.listen(0, '127.0.0.1', resolve));
  await until(async () => (await listeners()) > before, 'the server listens to Redis');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sockets: Socket[] = [];
  return {
    url,
    realtime,
    async connect(login?: SocketLogin): Promise<Socket> {
      const socket = await connect(url, login);
      sockets.push(socket);
      return socket;
    },
    async stop(): Promise<void> {
      for (const socket of sockets) socket.disconnect();
      await realtime.close();
    },
  };
}
export type RunningApi = Awaited<ReturnType<typeof startApi>>;

/** Everything that arrives on this socket, as `name` and payload. */
export function heardBy(socket: Socket): [name: string, payload: unknown][] {
  const heard: [string, unknown][] = [];
  socket.onAny((name: string, payload: unknown) => void heard.push([name, payload]));
  return heard;
}
