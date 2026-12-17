import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { Keyring } from '../crypto.js';
import { readReleaseCommit } from './release.js';

export const APP_ENVS = ['local', 'test', 'dev', 'staging', 'production'] as const;
export type AppEnv = (typeof APP_ENVS)[number];

/** Lists every problem at once, so fixing settings doesn't take one restart per mistake. */
export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`The settings are not valid:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

const onOff = (fallback: 'on' | 'off') =>
  z
    .enum(['on', 'off'])
    .default(fallback)
    .transform((value) => value === 'on');

const wholeNumber = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const list = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  );

const origins = list.refine(
  (items) => items.every((item) => URL.canParse(item) && new URL(item).origin === item),
  'must be a comma-separated list of origins such as https://app.example.com, without a path or *',
);

const emails = list.refine(
  (items) => items.every((item) => z.email().safeParse(item).success),
  'must be email addresses',
);

const paymentProviders = list.transform((items, ctx) =>
  items.map((item) => {
    const [, name = '', state] = /^([a-z][a-z0-9-]{1,39})(:retired)?$/.exec(item) ?? [];
    if (!name) ctx.addIssue({ code: 'custom', message: 'must look like "one,another:retired"' });
    return { name, retired: state !== undefined };
  }),
);

/** `com.shop.app/14:6D:...:E5`. An app has one entry for each certificate that it can be signed with. */
const androidApps = list.transform((items, ctx) => {
  const apps = new Map<string, string[]>();
  for (const item of items) {
    const [, name = '', fingerprint = ''] =
      /^([a-z]\w*(?:\.[a-z]\w*)+)\/((?:[0-9a-f]{2}:){31}[0-9a-f]{2})$/i.exec(item) ?? [];
    if (!name) ctx.addIssue({ code: 'custom', message: 'must look like "com.shop.app/<SHA-256 of the certificate>"' });
    apps.set(name, [...(apps.get(name) ?? []), fingerprint.toUpperCase()]);
  }
  return [...apps].map(([packageName, fingerprints]) => ({ packageName, fingerprints }));
});

const appleApps = list.refine(
  (items) => items.every((item) => /^[A-Z0-9]{10}(\.[A-Za-z0-9-]+)+$/.test(item)),
  'must look like "ABCDE12345.com.shop.app": the team ID and the bundle ID',
);

const storeLinks = list.refine(
  (items) => items.every((item) => z.url({ protocol: /^https$/ }).safeParse(item).success),
  'must be https addresses, separated by commas',
);

const trustProxy = z
  .string()
  .regex(/^(none|\d{1,2}|[\w.:/, ]+)$/)
  .refine((value) => value !== 'true', 'cannot be "true": anyone could then fake their address')
  .transform((value): false | number | string[] => {
    if (value === 'none') return false;
    if (/^\d+$/.test(value)) return Number(value);
    return value.split(',').map((item) => item.trim());
  })
  .optional();

const encryptionKeys = z.string().transform((value, ctx): Keyring => {
  const keys = new Map<string, Buffer>();
  for (const entry of value.split(',')) {
    const separator = entry.indexOf(':');
    const id = entry.slice(0, separator).trim();
    const key = Buffer.from(entry.slice(separator + 1).trim(), 'base64');
    if (separator < 1 || !/^[\w-]{1,20}$/.test(id) || key.length !== 32) {
      ctx.addIssue({ code: 'custom', message: 'must look like "k1:<32 bytes in base64>", newest key first' });
      return z.NEVER;
    }
    keys.set(id, key);
  }
  const [activeId] = keys.keys();
  return { activeId: activeId ?? '', keys };
});

const schema = z.object({
  APP_NAME: z
    .string()
    .regex(/^[a-z][a-z0-9-]{1,40}$/, 'must be lower case letters, digits and dashes')
    .default('backend-template'),
  /** The name people see, in emails and authenticator apps. */
  APP_TITLE: z.string().max(60).optional(),
  // No default on purpose: a server that forgets it must not start with local rules.
  APP_ENV: z.enum(APP_ENVS),
  HOST: z.string().default('127.0.0.1'),
  PORT: wholeNumber(4000, 1, 65535),
  PUBLIC_URL: z.url({ protocol: /^https?$/ }),
  WEB_ORIGINS: origins,
  TRUST_PROXY: trustProxy,
  APP_TIMEZONE: z
    .string()
    .default('Asia/Manila')
    .refine((zone) => Intl.supportedValuesOf('timeZone').includes(zone) || zone === 'UTC', 'is not a known time zone'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  API_DOCS: z.enum(['on', 'off']).optional(),
  REALTIME: onOff('on'),

  DB_HOST: z.string().default('127.0.0.1'),
  DB_PORT: wholeNumber(3307, 1, 65535),
  DB_NAME: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,40}$/, 'must be lower case letters, digits and underscores')
    .default('app'),
  DB_USER: z.string().default('app_user'),
  DB_PASSWORD: z.string().min(1),
  DB_MIGRATOR_USER: z.string().default('app_migrator'),
  DB_MIGRATOR_PASSWORD: z.string().optional(),
  DB_MAINTENANCE_USER: z.string().default('app_maintenance'),
  DB_MAINTENANCE_PASSWORD: z.string().optional(),
  DB_TLS: onOff('off'),
  // Only for a database whose certificate comes from a private authority.
  DB_TLS_CA_FILE: z.string().optional(),
  DB_POOL_SIZE: wholeNumber(10, 1, 200),

  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
  APP_SECRET: z.string().min(32, 'must be at least 32 characters'),
  DATA_ENCRYPTION_KEYS: encryptionKeys,

  SMTP_HOST: z.string().optional(),
  SMTP_PORT: wholeNumber(587, 1, 65535),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  MAIL_FROM: z.string().includes('@').default('no-reply@localhost'),
  ALERT_EMAIL: emails,
  // Where links in emails lead. Without it, the first of WEB_ORIGINS.
  WEB_URL: z.url({ protocol: /^https?$/ }).optional(),

  SIGNUP_MODE: z.enum(['invite', 'open']).default('invite'),
  PASSWORD_MIN_LENGTH: wholeNumber(15, 8, 64),
  PASSWORD_LEAK_CHECK: onOff('on'),
  MFA_REQUIRED: z.enum(['roles', 'all']).default('roles'),
  SESSION_DAYS: wholeNumber(30, 1, 90),
  JWT_KEYS_DIR: z.string().default('secrets/jwt'),

  STORAGE_DRIVER: z.enum(['disk', 's3']).default('disk'),
  STORAGE_DIR: z.string().default('storage'),
  S3_BUCKET: z.string().optional(),
  S3_REGION: z.string().optional(),
  S3_ENDPOINT: z.url({ protocol: /^https?$/ }).optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  CLAMAV_URL: z.url({ protocol: /^tcp$/ }).optional(),

  PAYMENT_PROVIDERS: paymentProviders,

  DOC_RENDER_BASE_URL: z.url({ protocol: /^https?$/ }).optional(),
  DOC_RENDER_API_KEY: z.string().optional(),
  DOC_RENDER_WEBHOOK_SECRET: z.string().optional(),

  PUSH_PROVIDER: z.enum(['none', 'expo']).default('none'),
  EXPO_ACCESS_TOKEN: z.string().optional(),
  ANDROID_APPS: androidApps,
  APPLE_APPS: appleApps,
  STORE_LINKS: storeLinks,
  // Where people ask to delete their account when they no longer have the app.
  SUPPORT_EMAIL: z.email().optional(),

  AUDIT_RETENTION_DAYS: wholeNumber(365, 30, 3650),
  TRASH_RETENTION_DAYS: wholeNumber(30, 1, 365),

  BACKUP_DIR: z.string().default('storage/backups'),
  BACKUP_KEEP_DAYS: wholeNumber(14, 0, 3650),
});

/** The names of all settings, so a test can check that .env.example explains each one. */
export const SETTING_NAMES = Object.keys(schema.shape);

/** Secrets that may come from a file instead, as Docker and most secret managers provide them. */
const FILE_SETTINGS = [
  'DB_PASSWORD',
  'DB_MIGRATOR_PASSWORD',
  'DB_MAINTENANCE_PASSWORD',
  'REDIS_URL',
  'APP_SECRET',
  'DATA_ENCRYPTION_KEYS',
  'SMTP_PASSWORD',
  'S3_SECRET_ACCESS_KEY',
  'DOC_RENDER_API_KEY',
  'DOC_RENDER_WEBHOOK_SECRET',
  'EXPO_ACCESS_TOKEN',
] as const;

const WEAK = /change-?me|example|^password|^secret|^test|^admin|^1234/i;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export type AppConfig = ReturnType<typeof toConfig>;

export interface DbLogin {
  user: string;
  password: string;
}

/** Reads and checks every setting. Throws `ConfigError` with the full list of problems. */
export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const problems: string[] = [];
  const values = readValues(env, problems);
  const parsed = schema.safeParse(values);
  if (!parsed.success) {
    problems.push(...parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`));
    throw new ConfigError(problems);
  }
  if (parsed.data.PASSWORD_MIN_LENGTH < 15 && parsed.data.MFA_REQUIRED !== 'all') {
    problems.push('PASSWORD_MIN_LENGTH: can only be below 15 when MFA_REQUIRED is "all" (NIST SP 800-63B-4)');
  }
  if (parsed.data.DOC_RENDER_BASE_URL && !parsed.data.DOC_RENDER_API_KEY) {
    problems.push('DOC_RENDER_API_KEY: is needed with DOC_RENDER_BASE_URL');
  }
  problems.push(...checkStorage(parsed.data), ...checkDeployed(parsed.data));
  if (problems.length > 0) throw new ConfigError(problems);
  return toConfig(parsed.data);
}

function readValues(env: NodeJS.ProcessEnv, problems: string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined && value !== '') values[key] = value;
  for (const key of FILE_SETTINGS) {
    const path = values[`${key}_FILE`];
    if (!path) continue;
    if (values[key]) problems.push(`${key}: set either ${key} or ${key}_FILE, not both`);
    try {
      values[key] = readFileSync(path, 'utf8').trim();
    } catch {
      problems.push(`${key}_FILE: the file can't be read`);
    }
  }
  return values;
}

/** Stricter rules for every server. Messages never contain the value itself. */
function checkDeployed(values: z.infer<typeof schema>): string[] {
  if (values.APP_ENV === 'local' || values.APP_ENV === 'test') return [];
  const problems: string[] = [];
  if (values.APP_NAME === 'backend-template') {
    problems.push('APP_NAME: give this project its own name. Files, jobs, backups and the database belong to it');
  }
  if (values.TRUST_PROXY === undefined) {
    problems.push('TRUST_PROXY: set it to your proxy, for example "loopback" for nginx on the same server, or "none"');
  }
  if (!values.PUBLIC_URL.startsWith('https://')) problems.push('PUBLIC_URL: must start with https://');
  if (values.WEB_ORIGINS.some((origin) => !origin.startsWith('https://'))) {
    problems.push('WEB_ORIGINS: every address must start with https://');
  }
  if (WEAK.test(values.APP_SECRET)) problems.push('APP_SECRET: is a development value');
  for (const key of ['DB_PASSWORD', 'DB_MIGRATOR_PASSWORD', 'DB_MAINTENANCE_PASSWORD'] as const) {
    const password = values[key];
    if (password !== undefined && (password.length < 16 || WEAK.test(password))) {
      problems.push(`${key}: is a development value or shorter than 16 characters`);
    }
  }
  if (!values.DB_TLS && !LOOPBACK.has(values.DB_HOST)) {
    problems.push('DB_TLS: must be "on" when the database is on another server');
  }
  if (!values.SMTP_HOST) problems.push('SMTP_HOST: is needed to send login links and alerts');
  if (values.MAIL_FROM.endsWith('@localhost')) problems.push('MAIL_FROM: set the address that emails come from');
  if (values.ALERT_EMAIL.length === 0) problems.push('ALERT_EMAIL: set who is told about failed jobs and attacks');
  if (!linkBase(values)?.startsWith('https://')) {
    problems.push('WEB_URL: set the https address of your web front end, where links in emails lead');
  }
  if (values.APP_ENV === 'production' && values.PAYMENT_PROVIDERS.some(({ name }) => name === 'fake')) {
    problems.push('PAYMENT_PROVIDERS: with "fake", anyone could mark an order as paid. It is only for tests');
  }
  if (values.STORAGE_DRIVER === 's3' && values.S3_ENDPOINT && !values.S3_ENDPOINT.startsWith('https://')) {
    problems.push('S3_ENDPOINT: must start with https://');
  }
  if (values.DOC_RENDER_BASE_URL && !values.DOC_RENDER_BASE_URL.startsWith('https://')) {
    problems.push('DOC_RENDER_BASE_URL: must start with https://');
  }
  if (values.PUSH_PROVIDER === 'expo' && !values.EXPO_ACCESS_TOKEN) {
    problems.push('EXPO_ACCESS_TOKEN: is needed with PUSH_PROVIDER, so that nobody else can send pushes to your app');
  }
  const redis = new URL(values.REDIS_URL);
  if (!redis.password) problems.push('REDIS_URL: needs a password');
  if (redis.protocol !== 'rediss:' && !LOOPBACK.has(redis.hostname)) {
    problems.push('REDIS_URL: must start with rediss:// when Redis is on another server');
  }
  return problems;
}

function checkStorage(values: z.infer<typeof schema>): string[] {
  if (values.STORAGE_DRIVER !== 's3') return [];
  const problems: string[] = [];
  if (!values.S3_BUCKET) problems.push('S3_BUCKET: is needed for s3');
  if (!values.S3_REGION && !values.S3_ENDPOINT) problems.push('S3_REGION: is needed, for example ap-southeast-1');
  if (Boolean(values.S3_ACCESS_KEY_ID) !== Boolean(values.S3_SECRET_ACCESS_KEY)) {
    problems.push('S3_ACCESS_KEY_ID: goes together with S3_SECRET_ACCESS_KEY');
  }
  return problems;
}

const toS3 = (values: z.infer<typeof schema>) => ({
  bucket: values.S3_BUCKET ?? '',
  // Services other than Amazon, such as Cloudflare R2, have one region and call it this.
  region: values.S3_REGION ?? 'auto',
  endpoint: values.S3_ENDPOINT,
  login:
    values.S3_ACCESS_KEY_ID && values.S3_SECRET_ACCESS_KEY
      ? { accessKeyId: values.S3_ACCESS_KEY_ID, secretAccessKey: values.S3_SECRET_ACCESS_KEY }
      : undefined,
  prefix: `${values.APP_NAME}/${values.APP_ENV}/files`,
});

const toDocRender = (values: z.infer<typeof schema>, deployed: boolean) => ({
  baseUrl: values.DOC_RENDER_BASE_URL ?? '',
  apiKey: values.DOC_RENDER_API_KEY ?? '',
  webhookSecret: values.DOC_RENDER_WEBHOOK_SECRET,
  // It refuses to call your own PC, and then it would also refuse the file.
  callbackUrl:
    deployed && values.DOC_RENDER_WEBHOOK_SECRET
      ? new URL('/webhooks/doc-render', values.PUBLIC_URL).toString()
      : undefined,
});

function toAddress(url: string): { host: string; port: number } {
  const { hostname, port } = new URL(url);
  return { host: hostname, port: Number(port || 3310) };
}

const linkBase = (values: z.infer<typeof schema>) => values.WEB_URL ?? values.WEB_ORIGINS[0];

/** `my-shop` becomes `My Shop`. */
const toTitle = (name: string) =>
  name
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');

function toConfig(values: z.infer<typeof schema>) {
  const deployed = values.APP_ENV !== 'local' && values.APP_ENV !== 'test';
  const login = (user: string, password: string | undefined): DbLogin | undefined =>
    password === undefined ? undefined : { user, password };
  return {
    app: {
      name: values.APP_NAME,
      title: values.APP_TITLE ?? toTitle(values.APP_NAME),
      env: values.APP_ENV,
      commit: readReleaseCommit(),
      host: values.HOST,
      port: values.PORT,
      publicUrl: values.PUBLIC_URL.replace(/\/+$/, ''),
      webOrigins: values.WEB_ORIGINS,
      webUrl: (linkBase(values) ?? values.PUBLIC_URL).replace(/\/+$/, ''),
      trustProxy: values.TRUST_PROXY ?? false,
      timezone: values.APP_TIMEZONE,
      logLevel: values.LOG_LEVEL,
      apiDocs: values.API_DOCS ? values.API_DOCS === 'on' : values.APP_ENV !== 'production',
      realtime: values.REALTIME,
      supportEmail: values.SUPPORT_EMAIL,
    },
    /** True on every server: dev, staging and production. */
    deployed,
    production: values.APP_ENV === 'production',
    db: {
      host: values.DB_HOST,
      port: values.DB_PORT,
      name: values.DB_NAME,
      auditName: `${values.DB_NAME}_audit`,
      trashName: `${values.DB_NAME}_trash`,
      restoreName: `${values.DB_NAME}_restore`,
      tls: values.DB_TLS,
      tlsCaFile: values.DB_TLS_CA_FILE,
      /** True when the traffic never leaves this machine. */
      sameMachine: LOOPBACK.has(values.DB_HOST),
      poolSize: values.DB_POOL_SIZE,
      logins: {
        app: { user: values.DB_USER, password: values.DB_PASSWORD } satisfies DbLogin,
        migrator: login(values.DB_MIGRATOR_USER, values.DB_MIGRATOR_PASSWORD),
        maintenance: login(values.DB_MAINTENANCE_USER, values.DB_MAINTENANCE_PASSWORD),
      },
    },
    redis: {
      url: values.REDIS_URL,
      // Several projects and environments can share one Redis server.
      prefix: `${values.APP_NAME}:${values.APP_ENV}`,
    },
    mail: {
      host: values.SMTP_HOST,
      port: values.SMTP_PORT,
      user: values.SMTP_USER,
      password: values.SMTP_PASSWORD,
      /** Email to another server always goes over an encrypted connection. */
      requireTls: deployed && !LOOPBACK.has(values.SMTP_HOST ?? ''),
      from: values.MAIL_FROM,
      alertTo: values.ALERT_EMAIL,
    },
    auth: {
      signUp: values.SIGNUP_MODE,
      passwordMinLength: values.PASSWORD_MIN_LENGTH,
      passwordLeakCheck: values.PASSWORD_LEAK_CHECK,
      mfaRequired: values.MFA_REQUIRED,
      sessionDays: values.SESSION_DAYS,
      keysDir: values.JWT_KEYS_DIR,
      // A token made for staging is refused on production, even if the keys were copied by mistake.
      audience: `${values.APP_NAME}:${values.APP_ENV}`,
    },
    storage: {
      // Both are on the same disk, so a finished upload is only renamed, not copied.
      folder: resolve(join(values.STORAGE_DIR, 'files')),
      tempFolder: resolve(join(values.STORAGE_DIR, 'tmp')),
      s3: values.STORAGE_DRIVER === 's3' ? toS3(values) : undefined,
      clamAv: values.CLAMAV_URL ? toAddress(values.CLAMAV_URL) : undefined,
    },
    payments: { providers: values.PAYMENT_PROVIDERS },
    docRender: values.DOC_RENDER_BASE_URL ? toDocRender(values, deployed) : undefined,
    push: values.PUSH_PROVIDER === 'expo' ? { accessToken: values.EXPO_ACCESS_TOKEN } : undefined,
    /** The apps that may open the links in our emails, and where people get them. */
    mobile: { androidApps: values.ANDROID_APPS, appleApps: values.APPLE_APPS, storeLinks: values.STORE_LINKS },
    secrets: { app: values.APP_SECRET, encryption: values.DATA_ENCRYPTION_KEYS },
    retention: { auditDays: values.AUDIT_RETENTION_DAYS, trashDays: values.TRASH_RETENTION_DAYS },
    backup: {
      folder: resolve(values.BACKUP_DIR),
      keepDays: values.BACKUP_KEEP_DAYS,
      /** Every night, on every server. */
      automatic: deployed && values.BACKUP_KEEP_DAYS > 0,
    },
  };
}
