import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import type { TestProject } from 'vitest/node';
import { rotateKeys } from '../../src/modules/auth/keys.js';

export interface TestServers {
  mysql: { host: string; port: number; rootPassword: string };
  redisUrl: string;
  s3: { endpoint: string; accessKeyId: string; secretAccessKey: string };
  /** A folder with one key for signing logins. Making a key is slow, so all tests share it. */
  keysDir: string;
}

declare module 'vitest' {
  export interface ProvidedContext {
    servers: TestServers;
  }
}

const PASSWORD = 'integration-tests-only';
const S3_LOGIN = { accessKeyId: 'integration', secretAccessKey: PASSWORD };

/**
 * Starts one MySQL, one Valkey and one S3 server for the whole run. Their data is gone afterwards.
 * Set TEST_MYSQL_URL (a root login), TEST_REDIS_URL and TEST_S3_URL to use servers that already run.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const { TEST_MYSQL_URL, TEST_REDIS_URL, TEST_S3_URL } = process.env;
  const keysDir = mkdtempSync(join(tmpdir(), 'jwt-keys-'));
  await rotateKeys(keysDir);
  const removeKeys = () => rmSync(keysDir, { recursive: true, force: true });
  if (TEST_MYSQL_URL && TEST_REDIS_URL && TEST_S3_URL) {
    const { hostname, port, password } = new URL(TEST_MYSQL_URL);
    const mysql = { host: hostname, port: Number(port || 3306), rootPassword: decodeURIComponent(password) };
    const s3 = { endpoint: TEST_S3_URL, ...S3_LOGIN };
    project.provide('servers', { mysql, redisUrl: TEST_REDIS_URL, s3, keysDir });
    return () => Promise.resolve(removeKeys());
  }
  const started: StartedTestContainer[] = [];
  const start = async (container: GenericContainer) => {
    const running = await container.start();
    started.push(running);
    return running;
  };
  const [mysql, redis, s3] = await Promise.all([
    start(
      new GenericContainer('mysql:8.4')
        .withEnvironment({ MYSQL_ROOT_PASSWORD: PASSWORD, MYSQL_ROOT_HOST: '%' })
        // Small and fast: nothing here needs to survive a crash.
        .withCommand([
          '--skip-log-bin',
          '--innodb-flush-log-at-trx-commit=0',
          '--innodb-buffer-pool-size=64M',
          '--performance-schema=OFF',
          '--max-connections=500',
        ])
        .withTmpFs({ '/var/lib/mysql': 'rw' })
        .withExposedPorts(3306)
        // The image first starts a temporary server on port 0. Only the second one is ready for use.
        .withWaitStrategy(Wait.forLogMessage(/ready for connections.*port: 3306/))
        .withStartupTimeout(120_000),
    ),
    start(
      new GenericContainer('valkey/valkey:9-alpine')
        .withCommand(['valkey-server', '--requirepass', PASSWORD, '--save', '', '--maxmemory-policy', 'noeviction'])
        .withExposedPorts(6379)
        .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/)),
    ),
    start(
      new GenericContainer('versity/versitygw:v1.12.0')
        .withEnvironment({ ROOT_ACCESS_KEY: S3_LOGIN.accessKeyId, ROOT_SECRET_KEY: S3_LOGIN.secretAccessKey })
        .withCommand(['posix', '/tmp'])
        .withExposedPorts(7070)
        .withWaitStrategy(Wait.forLogMessage(/service listening/)),
    ),
  ]);
  project.provide('servers', {
    mysql: { host: mysql.getHost(), port: mysql.getMappedPort(3306), rootPassword: PASSWORD },
    redisUrl: `redis://:${PASSWORD}@${redis.getHost()}:${redis.getMappedPort(6379)}`,
    s3: { endpoint: `http://${s3.getHost()}:${s3.getMappedPort(7070)}`, ...S3_LOGIN },
    keysDir,
  });
  return async () => {
    removeKeys();
    await Promise.all(started.map((container) => container.stop({ timeout: 0 })));
  };
}
