import { randomUUID } from 'node:crypto';
import type { Fetch } from '../../src/platform/http-client.js';

export interface PushMessage {
  to: string;
  title: string;
  body: string;
  data: { notificationId: string; userId: string; screen: string; id: string | null };
  [other: string]: unknown;
}

export const newPushToken = () => `ExponentPushToken[${randomUUID().replaceAll('-', '').slice(0, 22)}]`;

/** Answers like the push service of Expo, as docs.expo.dev described it in December 2026. Nothing leaves the test. */
export function createFakeExpo(accessToken: string) {
  /** The messages of each request, also of those that were refused. */
  const requests: PushMessage[][] = [];
  /** Answers for the next requests. Null stands for the normal one. */
  const next: (Response | null)[] = [];
  const tickets = new Map<string, string>();
  const fake = {
    requests,
    /** What was accepted and goes to a phone. */
    arrived: [] as PushMessage[],
    /**
     * What happens to messages for these tokens: refused at once, or 15 minutes later. Without a code it doesn't
     * say why, which its types allow.
     */
    refuseNow: new Map<string, string | undefined>(),
    refuseLater: new Map<string, string | undefined>(),
    /** Phones with an app of another Expo project. */
    otherProject: new Set<string>(),
    /** These make a whole request invalid. */
    malformed: new Set<string>(),
    /** Run before it looks at messages, and before somebody gets a receipt. */
    beforeSend: undefined as (() => Promise<unknown>) | undefined,
    beforeReceipts: undefined as (() => Promise<unknown>) | undefined,
    /** The next request is refused, or the one after `skip` others. */
    answerOnce: (status: number, code: string, skip = 0) =>
      void next.push(...Array<null>(skip).fill(null), refuse(status, code)),
    /** The next request gets a 200 with this text. */
    answerWith: (text: string) => void next.push(new Response(text, { status: 200 })),
    fetch: (async (url, { method, headers, body } = {}) => {
      const { origin, pathname } = new URL(url instanceof Request ? url.url : url);
      if (origin !== 'https://exp.host' || method !== 'POST') throw new Error(`Not for Expo: ${method} ${origin}`);
      if (new Headers(headers).get('authorization') !== `Bearer ${accessToken}`) return refuse(401, 'UNAUTHORIZED');
      const sent = JSON.parse(body as string) as PushMessage[] | { ids: string[] };
      if (pathname === '/--/api/v2/push/send' && Array.isArray(sent)) {
        requests.push(sent);
        await fake.beforeSend?.();
        return next.shift() ?? send(sent);
      }
      if (pathname !== '/--/api/v2/push/getReceipts' || Array.isArray(sent)) return refuse(404, 'NOT_FOUND');
      await fake.beforeReceipts?.();
      return next.shift() ?? receipts(sent.ids);
    }) as Fetch,
  };

  function send(messages: PushMessage[]): Response {
    if (messages.length > 100) return refuse(400, 'PUSH_TOO_MANY_NOTIFICATIONS');
    const wrong = messages.find(({ to }) => fake.malformed.has(to));
    // The real one repeats the token too.
    if (wrong) return refuse(400, 'VALIDATION_ERROR', `"to" must be a valid Expo push token, not ${wrong.to}`);
    const others = messages.filter(({ to }) => fake.otherProject.has(to)).length;
    if (others > 0 && others < messages.length) return refuse(400, 'PUSH_TOO_MANY_EXPERIENCE_IDS');
    return json(200, {
      data: messages.map((message) => {
        if (fake.refuseNow.has(message.to)) return problem(fake.refuseNow.get(message.to), message.to);
        const id = randomUUID();
        tickets.set(id, message.to);
        fake.arrived.push(message);
        return { status: 'ok', id };
      }),
    });
  }

  function receipts(ids: string[]): Response {
    const known = ids.flatMap((id) => {
      const to = tickets.get(id);
      if (to === undefined) return [];
      return [[id, fake.refuseLater.has(to) ? problem(fake.refuseLater.get(to), to) : { status: 'ok' }]];
    });
    return json(200, { data: Object.fromEntries(known) as object });
  }

  return fake;
}

const problem = (error: string | undefined, to: string) => ({
  status: 'error',
  message: `"${to}" could not be reached`,
  details: { error, expoPushToken: to },
});
const refuse = (status: number, code: string, message = 'For people') =>
  json(status, { errors: [{ code, message, isTransient: false }] });
const json = (status: number, body: object) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
