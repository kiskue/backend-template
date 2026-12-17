import { setTimeout as wait } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { getContext, runWithContext, setActor } from '../../../src/platform/context.js';

describe('request context', () => {
  it('keeps overlapping requests apart', async () => {
    const request = (id: string, delay: number) =>
      runWithContext({ requestId: id, actor: { type: 'anonymous', id: null } }, async () => {
        await wait(delay);
        setActor({ type: 'user', id }, `session-${id}`);
        await wait(delay);
        const { requestId, actor, sessionId } = getContext();
        return [requestId, actor.id, sessionId];
      });
    expect(await Promise.all([request('a', 10), request('b', 4)])).toEqual([
      ['a', 'a', 'session-a'],
      ['b', 'b', 'session-b'],
    ]);
  });

  it('is "system" outside a request', () => {
    expect(getContext().actor).toEqual({ type: 'system', id: null });
  });
});
