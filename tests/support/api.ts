import { generateSync } from 'otplib';
import request, { type Test } from 'supertest';
import { API_VERSIONS } from '../../src/api/versions.js';
import { createHttpApp } from '../../src/app/http-app.js';
import type { Container, Replacements } from '../../src/app/container.js';
import { HANDLERS } from '../../src/jobs/index.js';
import { hashPassword } from '../../src/modules/auth/passwords.js';
import type { Permission } from '../../src/modules/roles/permissions.js';
import { Role, RolePermission, UserRole } from '../../src/modules/roles/role.entity.js';
import { addBuiltInRoles, BASIC } from '../../src/modules/roles/roles.service.js';
import { newUser, User } from '../../src/modules/users/user.entity.js';
import { runWithContext } from '../../src/platform/context.js';
import type { EntityClass } from '../../src/platform/db/policy.js';
import type { ApiVersion } from '../../src/platform/http/versions.js';
import { OutboxMessage } from '../../src/platform/jobs/outbox-message.entity.js';
import { createTestContainer } from './container.js';

export const PASSWORD = 'violet tram under rain 42';
let passwordHash: Promise<string> | undefined;

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
export type Call = (method: Method, path: string, body?: object) => Test;

export interface Person {
  id: string;
  email: string;
  /** A code from this person's authenticator app. Every call gives one that is accepted. */
  code(): Promise<string>;
}

interface Options {
  versions?: readonly ApiVersion<Container>[];
  /** Tables that only this test has. */
  tables?: EntityClass[];
  /** What the services are built with instead, such as a `fetch` that reaches nobody. */
  parts?: Pick<Replacements, 'fetch' | 'logger'>;
  /** Services that this test replaces. */
  replace?: (container: Container) => Partial<Container>;
}

/** The whole API on the test servers. Each test file gets its own database, so files don't disturb each other. */
export async function createTestApi(env: Record<string, string> = {}, options: Options = {}) {
  const { versions = API_VERSIONS, tables = [], parts, replace } = options;
  const test = await createTestContainer({ PASSWORD_LEAK_CHECK: 'off', ...env }, tables, parts);
  const { app, container } = test;
  if (replace) Object.assign(container, replace(container));
  const { db } = container;
  await addBuiltInRoles(db);
  const http = createHttpApp({
    ...container,
    publicKeys: () => container.keys.jwks(),
    services: container,
    versions,
  });
  let count = 0;

  /** Adds a person directly to the database. `can` gives them a role of their own with these permissions. */
  async function person(
    options: Partial<Pick<User, 'email' | 'name' | 'status'>> & {
      can?: Permission[];
      roles?: string[];
      mfa?: boolean;
    } = {},
  ): Promise<Person> {
    count += 1;
    const { email = `person${count}@shop.test`, name = `Person ${count}`, status = 'active' } = options;
    const { can = [], roles = [], mfa = false } = options;
    const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    const user = newUser({ email, name, status });
    if (status !== 'invited') user.passwordHash = await (passwordHash ??= hashPassword(PASSWORD));
    if (mfa) Object.assign(user, { mfaSecret: secret, mfaEnabledAt: new Date() });
    await db.transaction(async (tx) => {
      await tx.save(user);
      const links = await tx.findBy(
        Role,
        [BASIC, ...roles].map((name) => ({ name })),
      );
      if (can.length > 0) {
        const role = Object.assign(new Role(), {
          name: `Role ${count}`,
          description: 'For a test',
          requiresMfa: false,
          builtIn: false,
        });
        links.push(await tx.save(role));
        await tx.save(can.map((permission) => Object.assign(new RolePermission(), { roleId: role.id, permission })));
      }
      await tx.save(links.map((role) => Object.assign(new UserRole(), { userId: user.id, roleId: role.id })));
    });
    return {
      id: user.id,
      email,
      async code() {
        await app.admin.query('UPDATE users SET mfaLastStep = NULL WHERE id = ?', [user.id]);
        const [rows] = await app.admin.query('SELECT mfaSecret IS NOT NULL AS ready FROM users WHERE id = ?', [
          user.id,
        ]);
        if (!(rows as { ready: number }[])[0]?.ready) throw new Error('This person has no authenticator app yet');
        const { mfaSecret } = await db.getRepository(User).findOneByOrFail({ id: user.id });
        return generateSync({ secret: mfaSecret ?? '' });
      },
    };
  }

  const url = (path: string) => (path.startsWith('/.') ? path : `/api/v1${path}`);

  /** A request without any login. */
  const call: Call = (method, path, body) => {
    const test = request(http)[method](url(path));
    return body ? test.send(body) : test;
  };

  /** Signs in the way a mobile app does, and returns a function that calls the API as that person. */
  async function phone(who: Person, password = PASSWORD) {
    let { data } = (await call('post', '/auth/login', { email: who.email, password, client: 'mobile' }).expect(200))
      .body as { data: Record<string, string> };
    if (data.status === 'code-needed') {
      const body = { challenge: data.challenge, code: await who.code(), client: 'mobile' };
      data = ((await call('post', '/auth/login/code', body).expect(200)).body as { data: Record<string, string> }).data;
    }
    const as: Call = (method, path, body) =>
      call(method, path, body).set('Authorization', `Bearer ${data.accessToken ?? ''}`);
    return Object.assign(as, { tokens: data as { accessToken: string; refreshToken: string } });
  }

  /** Signs in the way a web page does: with cookies, and a CSRF token on every change. */
  async function browser(who: Person, password = PASSWORD) {
    const agent = request.agent(http);
    const login = await agent.post(url('/auth/login')).send({ email: who.email, password }).expect(200);
    let { data } = login.body as { data: Record<string, string> };
    if (data.status === 'code-needed') {
      const body = { challenge: data.challenge, code: await who.code() };
      ({ data } = (await agent.post(url('/auth/login/code')).send(body).expect(200)).body as { data: typeof data });
    }
    const csrf = data.csrfToken ?? '';
    const as = (method: Method, path: string, body?: object, headers: Record<string, string> = {}) => {
      const test = agent[method](url(path)).set({ 'X-CSRF-Token': csrf, ...headers });
      return body ? test.send(body) : test;
    };
    return Object.assign(as, { agent, csrf, answer: login });
  }

  /** Does the saved jobs, as the worker would, until none are left. */
  async function runJobs(): Promise<void> {
    const messages = db.getRepository(OutboxMessage);
    for (;;) {
      const [message] = await messages.find({ order: { createdAt: 'ASC', id: 'ASC' }, take: 1 });
      if (!message) return;
      const handler = HANDLERS.find(({ job }) => job.name === message.type);
      if (!handler) throw new Error(`No handler for ${message.type}`);
      await runWithContext({ requestId: message.requestId, actor: { type: 'job', id: message.type } }, () =>
        handler.run(JSON.parse(message.payload), container, {
          logger: container.logger,
          attempt: 1,
          signal: new AbortController().signal,
        }),
      );
      await messages.delete({ id: message.id });
    }
  }

  /** Forgets all counted attempts. Other test files use the same Redis, so only our own keys are removed. */
  async function resetLimits(): Promise<void> {
    const prefix = `${app.config.redis.prefix}:`;
    const keys = await container.redis.keys(`${prefix}limit:*`);
    if (keys.length > 0) await container.redis.del(keys.map((key) => key.slice(prefix.length)));
  }

  return {
    ...test,
    http,
    resetLimits,
    call,
    person,
    phone,
    browser,
    runJobs,
    /** The token in the newest email to this address. */
    async linkTo(email: string): Promise<string> {
      await runJobs();
      const text = test.emails.filter((mail) => mail.to === email).at(-1)?.text ?? '';
      const token = /#token=([\w-]+)/.exec(text)?.[1];
      if (!token) throw new Error(`No link was sent to ${email}. Last email: ${text || 'none'}`);
      return token;
    },
    subjectsTo: (email: string) => test.emails.filter((mail) => mail.to === email).map((mail) => mail.subject),
  };
}

export type TestApi = Awaited<ReturnType<typeof createTestApi>>;
