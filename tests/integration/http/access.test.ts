import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_VERSIONS } from '../../../src/api/versions.js';
import { ALL_PERMISSIONS, type Permission } from '../../../src/modules/roles/permissions.js';
import { createTestApi, type Call, type TestApi } from '../../support/api.js';

let api: TestApi;
beforeAll(async () => {
  api = await createTestApi();
});
afterAll(() => api.stop());

// New endpoints are checked by these tests without adding anything here.
describe.each(API_VERSIONS)('every endpoint of API $name [ISO 8.3]', ({ name, routes }) => {
  const closed = routes.filter((route) => route.access !== 'public');
  const ask = async (call: Call, { method, path }: (typeof routes)[number]) => {
    const response = await call(
      method,
      path.replaceAll(/:\w+/g, () => randomUUID()),
    );
    return [response.status, (response.body as { code?: string }).code];
  };

  it('needs a login, unless it is open on purpose', async () => {
    expect(name).toBe('v1');
    for (const route of closed) {
      expect(await ask(api.call, route), `${route.method} ${route.path}`).toEqual([401, 'UNAUTHENTICATED']);
    }
  });

  it('refuses someone who has every permission except the one it needs', async () => {
    const needs = (route: (typeof routes)[number]) =>
      typeof route.access === 'string' ? undefined : (route.access.permission as Permission);
    for (const permission of new Set(closed.flatMap((route) => needs(route) ?? []))) {
      const can = ALL_PERMISSIONS.filter((item) => item !== permission);
      const phone = await api.phone(await api.person({ can, mfa: true }));
      for (const route of closed.filter((item) => needs(item) === permission)) {
        expect(await ask(phone, route), `${route.method} ${route.path}`).toEqual([403, 'FORBIDDEN']);
      }
    }
  });

  it('does nothing for someone who still has to set up two-step sign-in', async () => {
    const phone = await api.phone(await api.person({ can: ALL_PERMISSIONS }));
    for (const route of closed.filter((item) => item.access !== 'mfa-setup')) {
      expect(await ask(phone, route), `${route.method} ${route.path}`).toEqual([403, 'MFA_SETUP_REQUIRED']);
    }
  });
});
