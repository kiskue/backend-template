import { getMetadataArgsStorage } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ENTITIES } from '../../../src/app/entities.js';
import { SlideDeck } from '../../../src/modules/slides/slide-deck.entity.js';
import { User } from '../../../src/modules/users/user.entity.js';
import type { EntityClass } from '../../../src/platform/db/policy.js';
import { IdempotencyKey } from '../../../src/platform/http/idempotency-key.entity.js';
import { createTestApi, PASSWORD, type TestApi } from '../../support/api.js';

let api: TestApi;
beforeAll(async () => {
  api = await createTestApi();
});
beforeEach(() => api.resetLimits());
afterAll(() => api.stop());

describe('a copy of personal data [ISO 5.34]', () => {
  it('has everything about the person, and no secrets', async () => {
    const person = await api.person({ name: 'Niña', mfa: true });
    const as = await api.phone(person);
    const answer = await as('post', '/me/data', { password: PASSWORD, code: await person.code() }).expect(200);
    expect(answer.headers['content-disposition']).toMatch(/^attachment; filename=personal-data-\d{4}-\d\d-\d\d\.json$/);
    expect(answer.headers['content-type']).toContain('application/json');
    expect(answer.body).toMatchObject({
      account: { id: person.id, email: person.email, name: 'Niña', roles: ['user'], recoveryCodesLeft: 0 },
      devices: [{ client: 'mobile', signedOutAt: null }],
      payments: [],
      activity: expect.arrayContaining([expect.objectContaining({ action: 'login.success' })]) as unknown[],
    });
    const { mfaSecret, passwordHash } = await api.container.db.getRepository(User).findOneByOrFail({ id: person.id });
    for (const secret of [mfaSecret, passwordHash, 'salt', 'Hash']) expect(answer.text).not.toContain(secret);
    expect(await api.app.history({ action: 'personal-data.exported', actorId: person.id })).toHaveLength(1);
  });

  it('needs the password, and the code when two-step sign-in is on', async () => {
    const person = await api.person({ mfa: true });
    const as = await api.phone(person);
    await as('post', '/me/data', { password: 'wrong wrong wrong wrong' }).expect(400);
    const answer = await as('post', '/me/data', { password: PASSWORD }).expect(400);
    expect(answer.body).toMatchObject({ errors: [{ field: 'code' }] });
    expect(await api.app.history({ action: 'personal-data.exported', actorId: person.id })).toEqual([]);
  });

  it('can be made by staff for someone who asks, and only with the right to do so [ISO 8.3]', async () => {
    const person = await api.person();
    const office = await api.person({ can: ['users.export'], mfa: true });
    const answer = await (await api.phone(office))('get', `/users/${person.id}/data`).expect(200);
    expect(answer.body).toMatchObject({ account: { email: person.email } });
    const [entry] = await api.app.history({ action: 'personal-data.exported', entityId: person.id });
    expect(entry).toMatchObject({ actorId: office.id });
    const reader = await api.phone(await api.person({ can: ['users.read'], mfa: true }));
    await reader('get', `/users/${person.id}/data`).expect(403);
  });
});

it('every table about people is part of the copy, or has a reason why not [ISO 5.34]', () => {
  const reasons = new Map<EntityClass, string>([
    [IdempotencyKey, 'Copies of answers, for an app that asks again. The records are in the copy themselves'],
    [SlideDeck, 'Only who gets a message when the slides are ready'],
  ]);
  const { columns, relations } = getMetadataArgsStorage();
  const aboutPeople = (entity: EntityClass) =>
    entity === User ||
    columns.some(({ target, propertyName }) => target === entity && propertyName === 'userId') ||
    relations.some(
      ({ target, type }) => target === entity && typeof type === 'function' && (type as () => unknown)() === User,
    );
  const covered = new Set(Object.values(api.container.personalData.parts).flatMap(({ tables }) => tables));
  const forgotten = ENTITIES.filter((entity) => aboutPeople(entity) && !covered.has(entity) && !reasons.has(entity));
  // Add it to `personalData` in src/app/container.ts, see docs/adding-a-feature.md.
  expect(forgotten.map(({ name }) => name)).toEqual([]);
});
