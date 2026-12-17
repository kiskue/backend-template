import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUIDv7 } from 'node:crypto';

/** Who is making a change. Written to every audit entry. */
export interface Actor {
  type: 'user' | 'job' | 'webhook' | 'system' | 'anonymous';
  id: string | null;
}

export interface RequestContext {
  requestId: string;
  actor: Actor;
  ip?: string;
  userAgent?: string;
  apiVersion?: string;
  sessionId?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

/** Runs `fn` so that everything it calls, including after `await`, sees this context. */
export function runWithContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

/** The current context, or a "system" one outside requests and jobs (scripts, startup). */
export function getContext(): RequestContext {
  return storage.getStore() ?? { requestId: randomUUIDv7(), actor: { type: 'system', id: null } };
}

/** Called once the caller is known, so later audit entries name them. */
export function setActor(actor: Actor, sessionId?: string): void {
  const context = storage.getStore();
  if (!context) return;
  context.actor = actor;
  if (sessionId !== undefined) context.sessionId = sessionId;
}
