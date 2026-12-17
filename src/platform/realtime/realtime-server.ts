import type { IncomingMessage, Server as HttpServer } from 'node:http';
import cookieParser from 'cookie-parser';
import type { Express, Request, Response } from 'express';
import type { Redis } from 'ioredis';
import { type DefaultEventsMap as Any, type Namespace, Server, type Socket } from 'socket.io';
import type { AppConfig } from '../config/config.js';
import { runWithContext } from '../context.js';
import { AppError, forbidden, notFound, unauthenticated } from '../errors.js';
import { toAppError } from '../http/error-handler.js';
import { assertAllowed, type Authenticator, PER_ADDRESS } from '../http/mount.js';
import { contextOf } from '../http/request-context.js';
import { toErrorBody } from '../http/respond.js';
import type { AuthContext } from '../http/route.js';
import { isFromUs } from '../http/security.js';
import { parseInput } from '../http/validate.js';
import { type ApiVersion, assertSupported } from '../http/versions.js';
import type { Logger } from '../logging/logger.js';
import { addressKey, type Limit, type RateLimiter } from '../security/rate-limiter.js';
import { channelOf, type Delivery, sessionRoom, userRoom } from './realtime.js';

const PER_USER: Limit = { name: 'event', max: 120, windowSeconds: 60, whenUnavailable: 'allow' };
/** An app that keeps sending after this many refusals is cut off. */
const MAX_REFUSALS = 100;
/** Room for many open tabs. Counted per process. */
const MAX_SOCKETS_PER_USER = 50;

export interface SocketAuthenticator extends Authenticator {
  /** The same login with the rights it has now. Throws when its session has ended. */
  reload(auth: AuthContext): Promise<AuthContext>;
}

export interface RealtimeDeps<Services> {
  /** The Express app, which knows the proxy settings. */
  app: Express;
  server: HttpServer;
  config: AppConfig;
  logger: Logger;
  redis: Redis;
  auth: SocketAuthenticator;
  limiter: RateLimiter;
  services: Services;
  versions: readonly ApiVersion<Services>[];
}

interface SocketData {
  auth: AuthContext;
}
type AppSocket = Socket<Any, Any, Any, SocketData>;
type AppNamespace = Namespace<Any, Any, Any, SocketData>;

/**
 * Sockets for apps that want to know at once when something changes. Each API version has its own namespace,
 * such as `/v1`. A socket has the same login as a request, and is closed when that login stops working. Apps
 * then connect again by themselves, with a new token.
 */
export class RealtimeServer<Services> {
  private readonly io: Server;
  private readonly namespaces: AppNamespace[];
  private readonly subscriber: Redis;

  constructor(private readonly deps: RealtimeDeps<Services>) {
    const { app, server, versions } = deps;
    const io = new Server(server, {
      // With the older long polling, all requests of one person would have to reach the same process.
      transports: ['websocket'],
      serveClient: false,
      connectTimeout: 10_000,
      maxHttpBufferSize: 100 * 1024,
    });
    io.engine.use((req: IncomingMessage, _res: unknown, next: () => void) => {
      // What Express does with its own requests. So the same code checks every login and address.
      Object.setPrototypeOf(req, (app as unknown as { request: object }).request);
      next();
    });
    io.engine.use((req: IncomingMessage, res: unknown, next: (error?: unknown) => void) =>
      cookieParser()(req as Request, res as Response, next),
    );
    io.engine.use((req: IncomingMessage, _res: unknown, next: (error?: unknown) => void) => {
      const request = req as Request;
      this.letIn(request).then(
        () => next(),
        (error: unknown) => next(this.refusal(error, request)),
      );
    });
    io.of('/').use((_socket, next) => next(new Error('Connect to an API version, such as /v1')));
    this.io = io;
    this.namespaces = versions.map((version) => this.serve(version));
    this.subscriber = this.subscribe();
  }

  /** Also closes the HTTP server, and waits until its last requests are answered. */
  async close(): Promise<void> {
    this.subscriber.disconnect();
    await this.io.close();
  }

  private serve(version: ApiVersion<Services>): AppNamespace {
    const namespace = this.io.of(`/${version.name}`) as AppNamespace;
    namespace.use((socket, next) => {
      const request = socket.request as Request;
      void inContext(socket, version, async () => {
        try {
          socket.data.auth = await this.authorize(namespace, version, socket);
          next();
        } catch (error) {
          next(this.refusal(error, request));
        }
      });
    });
    namespace.on('connection', (socket) => inContext(socket, version, () => this.welcome(socket, version)));
    return namespace;
  }

  /** Before a connection opens. */
  private async letIn(req: Request): Promise<void> {
    // Browsers let any website open a socket here, and send our cookies along.
    if (!isFromUs(this.deps.config, req)) {
      throw forbidden('ORIGIN_NOT_ALLOWED', 'Sockets from this website are not allowed');
    }
    await this.deps.limiter.consume(PER_ADDRESS, addressKey(req.ip));
  }

  /** Who opens this socket. Throws unless they may. */
  private async authorize(
    namespace: AppNamespace,
    version: ApiVersion<Services>,
    socket: AppSocket,
  ): Promise<AuthContext> {
    const { auth: authenticator, limiter } = this.deps;
    const request = socket.request as Request;
    // Counted again, because one connection can try many tokens.
    await limiter.consume(PER_ADDRESS, addressKey(request.ip));
    assertSupported(version);
    const { token } = socket.handshake.auth as { token?: unknown };
    if (typeof token === 'string') request.headers.authorization = `Bearer ${token}`;
    const auth = await authenticator.authenticate(request);
    if (!auth) throw unauthenticated();
    assertAllowed('signed-in', auth);
    if ((namespace.adapter.rooms.get(userRoom(auth.userId))?.size ?? 0) >= MAX_SOCKETS_PER_USER) {
      throw new AppError(429, 'TOO_MANY_SOCKETS', 'The app is open in too many places');
    }
    return auth;
  }

  /** The app finds the same code as in an API answer in `error.data.code` of its `connect_error`. */
  private refusal(thrown: unknown, req: Request): Error {
    const error = toAppError(thrown);
    const fields = { code: error.code, ip: req.ip, origin: req.get('origin') };
    if (error.status >= 500) this.deps.logger.error({ ...fields, err: thrown }, 'Socket refused');
    else this.deps.logger.info(fields, 'Socket refused');
    return Object.assign(new Error(error.message), { data: { code: error.code } });
  }

  private welcome(socket: AppSocket, version: ApiVersion<Services>): void {
    const { logger, auth: authenticator } = this.deps;
    const { auth } = socket.data;
    const started = Date.now();
    // The server chooses the rooms. An app can't ask for one.
    void socket.join([userRoom(auth.userId), sessionRoom(auth.sessionId)]);
    // When the session ended just before this line, nobody could tell this socket yet.
    authenticator.reload(auth).catch(() => socket.conn.close());
    const timer = setTimeout(() => socket.conn.close(), auth.tokenExpiresAt.getTime() - started);
    socket.on('disconnect', (reason) => {
      clearTimeout(timer);
      // An app can also leave only the version. The connection under it would stay open without any limit.
      socket.conn.close();
      const seconds = Math.round((Date.now() - started) / 1000);
      inContext(socket, version, () => logger.info({ socket: socket.id, reason, seconds }, 'Socket closed'));
    });
    let refusals = 0;
    socket.onAny((name: string, ...values: unknown[]) => {
      const answer = typeof values.at(-1) === 'function' ? (values.pop() as (body: object) => void) : undefined;
      void inContext(socket, version, async () => {
        try {
          const data = await this.receive(socket, version, name, values[0]);
          answer?.({ success: true, message: 'OK', data });
        } catch (thrown) {
          const error = toAppError(thrown);
          if (error.status >= 500) logger.error({ err: thrown, event: name }, 'Event failed');
          else logger.info({ event: name, code: error.code }, 'Event refused');
          answer?.(toErrorBody(error));
          refusals += 1;
          if (refusals > MAX_REFUSALS) socket.conn.close();
        }
      });
    });
    logger.info({ socket: socket.id, ip: (socket.request as Request).ip }, 'Socket opened');
  }

  /** An event from an app goes through the same checks as a request. */
  private async receive(
    socket: AppSocket,
    version: ApiVersion<Services>,
    name: string,
    value: unknown,
  ): Promise<unknown> {
    const { auth: authenticator, limiter, services } = this.deps;
    await limiter.consume(PER_USER, socket.data.auth.userId);
    const event = version.events?.find((candidate) => candidate.name === name);
    if (!event) throw notFound('Event');
    // Their rights may have changed since the socket was opened.
    const auth = await authenticator.reload(socket.data.auth);
    try {
      assertAllowed(event.access, auth);
    } catch (error) {
      await authenticator.refused?.(auth, `EVENT ${name}`);
      throw error;
    }
    const data = await event.handler({ payload: parseInput(event.payload, value), auth }, services);
    return event.response ? event.response.parse(data) : null;
  }

  /** Listens on a connection of its own, because Redis allows nothing else on one that listens. */
  private subscribe(): Redis {
    const { config, redis, logger } = this.deps;
    const subscriber = redis.duplicate({
      enableOfflineQueue: true,
      maxRetriesPerRequest: null,
      commandTimeout: undefined,
    });
    let missed = false;
    subscriber.on('close', () => (missed = true));
    subscriber.on('ready', () => {
      // Apps load everything again after they connect. So this repairs whatever they didn't hear meanwhile.
      if (missed) for (const { sockets } of this.namespaces) for (const socket of sockets.values()) socket.conn.close();
      missed = false;
    });
    // The main connection already reports that Redis is down.
    subscriber.on('error', () => undefined);
    subscriber.on('message', (_channel, text: string) => this.deliver(JSON.parse(text) as Delivery));
    subscriber
      .subscribe(channelOf(config))
      .catch((error: unknown) => logger.error({ err: error }, 'Realtime messages are not received'));
    return subscriber;
  }

  private deliver({ rooms, event, payload }: Delivery): void {
    for (const namespace of this.namespaces) {
      if (event !== undefined) {
        namespace.to(rooms).emit(event, payload);
        continue;
      }
      for (const room of rooms) {
        for (const id of namespace.adapter.rooms.get(room) ?? []) namespace.sockets.get(id)?.conn.close();
      }
    }
  }
}

/** Gives log lines and audit entries the same details as for a request. */
function inContext<T>(socket: AppSocket, { name }: Pick<ApiVersion, 'name'>, work: () => T): T {
  const { auth } = socket.data as Partial<SocketData>;
  const caller = auth ? { actor: { type: 'user' as const, id: auth.userId }, sessionId: auth.sessionId } : {};
  return runWithContext({ ...contextOf(socket.request as Request), ...caller, apiVersion: name }, work);
}
