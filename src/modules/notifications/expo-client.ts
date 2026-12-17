import { z } from 'zod';
import { type Fetch, type HttpAnswer, HttpClient } from '../../platform/http-client.js';

/** Expo takes no more in one request. */
export const MAX_MESSAGES = 100;

/** See https://docs.expo.dev/push-notifications/sending-notifications for what each field does. */
export interface PushMessage {
  to: string;
  title: string;
  body: string;
  data: Record<string, string | null>;
  channelId: string;
  sound: 'default';
  priority: 'high';
  badge: number;
  ttl: number;
  tag: string;
  collapseId: string;
}

/**
 * What became of one message. Expo has it, and `ticket` asks later whether it arrived. Or it will not deliver it,
 * and `problem` is the code that says why. Or it could not help right now, and the message can be sent again.
 */
export type Outcome = { ticket: string } | { problem: string } | { error: Error };

/** Only codes are kept, because the texts of Expo repeat push tokens. */
const code = z.string().regex(/^\w{1,60}$/);
const refusal = z.object({ details: z.object({ error: code }) });
// Whatever else it says about a message, it has looked at it, so nobody may get it a second time.
const ticketsSchema = z.object({
  data: z.array(
    z
      .union([
        z.object({ status: z.literal('ok'), id: z.string() }).transform(({ id }) => ({ ticket: id })),
        refusal.transform(({ details }) => ({ problem: details.error })),
      ])
      .catch({ problem: 'UNKNOWN' }),
  ),
});
const receiptsSchema = z.object({
  data: z.record(
    z.string(),
    z
      .union([
        z.object({ status: z.literal('ok') }).transform(() => null),
        refusal.transform(({ details }) => details.error),
      ])
      .catch('UNKNOWN'),
  ),
});
const errorsSchema = z.object({ errors: z.array(z.object({ code })).min(1) });

export const UNREADABLE = 'UNREADABLE_ANSWER';

/** It could not help right now, for example because it is down, too busy, or doesn't accept our access token. */
export class ExpoError extends Error {
  override readonly name = 'ExpoError';
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`Expo answered ${code}`);
  }

  /** Our access token is missing, wrong, or may not do this. Expo only promises the code. */
  get refusesUs(): boolean {
    return this.code === 'UNAUTHORIZED' || this.status === 401 || this.status === 403;
  }
}

/** Talks to the push service of Expo, which passes messages on to Google and Apple. */
export class ExpoClient {
  private readonly http: HttpClient;

  constructor({ accessToken, fetch }: { accessToken?: string | undefined; fetch?: Fetch | undefined }) {
    this.http = new HttpClient({
      baseUrl: 'https://exp.host',
      headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
      // Giving up too early would send messages again that it already has.
      timeoutMs: 30_000,
      fetch,
    });
  }

  /** Up to `MAX_MESSAGES`. Says what became of each one, in the same order, and never throws. */
  async send(messages: PushMessage[]): Promise<Outcome[]> {
    const all = (outcome: Outcome) => messages.map(() => outcome);
    let answer: HttpAnswer;
    try {
      answer = await this.http.send({ method: 'POST', path: '/--/api/v2/push/send', body: messages });
    } catch (error) {
      return all({ error: error as Error });
    }
    if (answer.status === 200) {
      const tickets = read(answer, ticketsSchema)?.data;
      return tickets?.length === messages.length ? tickets : all({ problem: UNREADABLE });
    }
    const error = errorOf(answer);
    if (error.status !== 400 || error.refusesUs) return all({ error });
    if (messages.length === 1) return all({ problem: error.code });
    // It refuses all of them when one has a wrong token, and when they belong to two projects in Expo.
    const middle = Math.ceil(messages.length / 2);
    const first = await this.send(messages.slice(0, middle));
    const rest = messages.slice(middle);
    const stop = first.find((outcome) => 'error' in outcome);
    return [...first, ...(stop ? rest.map(() => stop) : await this.send(rest))];
  }

  /**
   * What became of messages that it accepted: null when Google or Apple have it, otherwise a code. Expo may not
   * know all of them yet, and forgets them after a day.
   */
  async receipts(tickets: string[]): Promise<Map<string, string | null>> {
    const body = { ids: tickets };
    const answer = await this.http.send({ method: 'POST', path: '/--/api/v2/push/getReceipts', body });
    if (answer.status !== 200) throw errorOf(answer);
    const receipts = read(answer, receiptsSchema);
    if (!receipts) throw new ExpoError(200, UNREADABLE);
    return new Map(Object.entries(receipts.data));
  }
}

/** Null when the answer has another form. */
function read<Schema extends z.ZodType>(answer: HttpAnswer, schema: Schema): z.output<Schema> | null {
  try {
    return schema.parse(answer.json());
  } catch {
    return null;
  }
}

/** Without a code it is not from the push service itself, but for example from a proxy in front of it. */
const errorOf = (answer: HttpAnswer): ExpoError =>
  new ExpoError(answer.status, read(answer, errorsSchema)?.errors[0]?.code ?? `HTTP ${answer.status}`);
