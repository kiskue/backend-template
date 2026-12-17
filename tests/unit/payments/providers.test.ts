import { describe, expect, it } from 'vitest';
import { createPayments } from '../../../src/modules/payments/create-payments.js';
import { type PaymentProvider, PaymentRefused } from '../../../src/modules/payments/provider.js';
import { ask, Providers } from '../../../src/modules/payments/providers.js';
import { testConfig } from '../../support/config.js';

const named = (name: string) => ({ name, title: name.toUpperCase() }) as PaymentProvider;

describe('payment providers', () => {
  it('that are retired can not be chosen, but still handle their old payments', () => {
    const providers = new Providers([named('one'), named('old')], new Set(['old']));
    expect(providers.offered().map(({ name }) => name)).toEqual(['one']);
    expect(providers.get('old').name).toBe('old');
    // With one left, nobody has to choose.
    expect(providers.choose().name).toBe('one');
    expect(() => providers.choose('old')).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => providers.get('other')).toThrow(expect.objectContaining({ status: 404 }));
  });

  it('can all be off', () => {
    expect(() => new Providers([]).choose()).toThrow(expect.objectContaining({ status: 503 }));
  });

  it('must be known, so a typing mistake stops the start instead of the first customer', () => {
    const start = (value: string) =>
      createPayments({ config: testConfig({ PAYMENT_PROVIDERS: value }) } as Parameters<typeof createPayments>[0]);
    expect(() => start('paymogno')).toThrow('"paymogno" is not known here. Known: fake');
    expect(start('fake').providers.offered()).toHaveLength(1);
  });
});

describe('asking a provider', () => {
  it('passes on a clear no, and turns everything else into "try again"', async () => {
    await expect(ask(() => Promise.resolve('yes'))).resolves.toBe('yes');
    await expect(ask(() => Promise.reject(new PaymentRefused('No')))).rejects.toThrow('No');
    const broken = ask(() => Promise.reject(new Error('secret detail')));
    await expect(broken).rejects.toMatchObject({
      status: 503,
      message: expect.not.stringContaining('secret') as string,
    });
  });
});
