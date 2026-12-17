import { describe, expect, it } from 'vitest';
import { Turns } from '../../../src/platform/turns.js';

const soon = () => new Promise((resolve) => setImmediate(resolve));

describe('taking turns', () => {
  it('never runs more at once than allowed, and keeps the order', async () => {
    const turns = new Turns(2);
    const order: number[] = [];
    let running = 0;
    let most = 0;
    await Promise.all(
      [1, 2, 3, 4, 5, 6, 7].map((number) =>
        turns.run(async () => {
          order.push(number);
          most = Math.max(most, (running += 1));
          await soon();
          running -= 1;
        }),
      ),
    );
    expect(most).toBe(2);
    expect(order).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('goes on after a failure', async () => {
    const turns = new Turns(1);
    const failed = turns.run(() => Promise.reject(new Error('no')));
    const next = turns.run(() => Promise.resolve('yes'));
    await expect(failed).rejects.toThrow('no');
    expect(await next).toBe('yes');
    expect(await turns.run(() => Promise.resolve('again'))).toBe('again');
  });
});
