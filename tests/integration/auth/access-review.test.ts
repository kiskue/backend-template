import { afterAll, beforeAll, expect, it } from 'vitest';
import { reviewAccess } from '../../../src/modules/users/access-review.js';
import { createTestApi, type TestApi } from '../../support/api.js';

let api: TestApi;
beforeAll(async () => {
  api = await createTestApi();
});
afterAll(() => api.stop());

it('the access review lists who may do what, and what to look at [ISO 5.18]', async () => {
  const boss = await api.person({ name: 'Boss, The', roles: ['admin'], mfa: true });
  await api.person({ name: 'Ana', can: ['users.read', 'audit.read'] });
  await api.person({ name: '=Cmd()', status: 'disabled', can: ['users.read'] });
  await api.person({ name: 'Customer' });
  await api.phone(boss);
  const later = new Date(Date.now() + 91 * 86_400_000);
  const { csv, ...counts } = await reviewAccess(api.container.db, later);
  expect(counts).toEqual({ withAccess: 3, others: 1 });
  const day = '[0-9T:.Z-]+';
  const [title, ...lines] = csv.trim().split('\r\n');
  expect(title).toBe('name,email,status,roles,may,twoStepSignIn,lastLogin,created,look');
  expect(lines).toHaveLength(3);
  // A name that a spreadsheet would run as a formula gets a quote in front.
  expect(lines.find((line) => line.includes('Cmd'))).toMatch(
    new RegExp(
      `^'=Cmd\\(\\),[^,]+,disabled,Role \\d+,users\\.read,off,,${day},"disabled, so the roles can be taken away"$`,
    ),
  );
  expect(lines.find((line) => line.startsWith('Ana'))).toMatch(
    new RegExp(
      `^Ana,[^,]+,active,Role \\d+,audit\\.read users\\.read,off,,${day},"not used for 91 days, no two-step sign-in"$`,
    ),
  );
  expect(lines.find((line) => line.startsWith('"Boss'))).toMatch(
    new RegExp(`^"Boss, The",[^,]+,active,admin,everything,on,${day},${day},not used for 9[01] days$`),
  );
});
