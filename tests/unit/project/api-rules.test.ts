import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { API_VERSIONS } from '../../../src/api/versions.js';
import { needsMfa, PERMISSIONS } from '../../../src/modules/roles/permissions.js';
import { buildOpenApi, toSchema } from '../../../src/platform/http/openapi.js';

/** Finds objects in an input schema that would silently accept unknown fields. */
function looseObjects(schema: unknown, path = ''): string[] {
  if (typeof schema !== 'object' || schema === null) return [];
  const { type, properties, additionalProperties } = schema as Record<string, unknown>;
  const loose =
    type === 'object' && properties !== undefined && additionalProperties !== false ? [path || '(body)'] : [];
  return [...loose, ...Object.entries(schema).flatMap(([key, value]) => looseObjects(value, `${path}/${key}`))];
}

describe.each(API_VERSIONS)('API $name', (version) => {
  it('matches its saved description. Run "npm run openapi" after changing a route', () => {
    const saved = JSON.parse(readFileSync(`openapi/${version.name}.json`, 'utf8')) as unknown;
    expect(JSON.parse(JSON.stringify(buildOpenApi(version, 'API')))).toEqual(saved);
  });

  it('has routes that state who may use them [ISO 5.15]', () => {
    for (const { method, path, access } of version.routes) {
      const name = `${method} ${path}`;
      if (typeof access === 'string') expect(['public', 'signed-in', 'mfa-setup'], name).toContain(access);
      else expect(PERMISSIONS, name).toHaveProperty([access.permission]);
    }
  });

  it('is open to strangers only here. Add a route to this list when that is what you want [ISO 8.3]', () => {
    const open = version.routes
      .filter(({ access }) => access === 'public')
      .map(({ method, path }) => `${method} ${path}`);
    expect(open).toEqual([
      'post /auth/login',
      'post /auth/login/code',
      'post /auth/refresh',
      'post /auth/logout',
      'post /auth/sign-up',
      'post /auth/sign-up/complete',
      'post /auth/invitation/accept',
      'post /auth/forgot-password',
      'post /auth/reset-password',
    ]);
  });

  it('asks for a recent code only where the permission needs two-step sign-in anyway [ISO 8.2]', () => {
    for (const { method, path, access } of version.routes) {
      if (typeof access === 'string' || !access.recentMfa) continue;
      expect(needsMfa(access.permission), `${method} ${path}`).toBe(true);
    }
  });

  it('refuses unknown fields everywhere [ISO 8.28]', () => {
    for (const { method, path, params, query, body } of version.routes) {
      for (const schema of [params, query, body]) {
        if (schema) expect(looseObjects(toSchema(schema, 'input')), `${method} ${path}`).toEqual([]);
      }
      if (path.includes(':')) expect(params, `${method} ${path} needs a params schema`).toBeDefined();
    }
    for (const { name, payload } of version.events ?? []) {
      expect(looseObjects(toSchema(payload, 'input')), `event ${name}`).toEqual([]);
    }
  });
});
