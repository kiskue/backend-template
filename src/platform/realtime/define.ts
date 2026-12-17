import type { z } from 'zod';
import type { Access, AuthContext } from '../http/route.js';

/** With a dot, such as `order.changed`, because Socket.IO uses names like `disconnect` itself. */
type Name = `${string}.${string}`;

/** Something the server tells an app. */
export interface Message<Payload> {
  name: Name;
  schema: z.ZodType<Payload>;
}

/**
 * Describes a message. Put in only what an app needs to ask the API for the rest, usually an ID. Messages get
 * lost when a phone has no signal, so they say that something changed, and the API says what.
 */
export const defineMessage = <Payload>(name: Name, schema: z.ZodType<Payload>): Message<Payload> => ({
  name,
  schema,
});

type SocketAccess<Permission extends string = string> = Exclude<Access<Permission>, 'public' | 'mfa-setup'>;

/** Something an app may send over its socket. */
export interface EventDefinition<Services, A, P extends z.ZodType> {
  name: Name;
  access: A;
  payload: P;
  /** What the app gets back. Anything else that the handler returns is left out. */
  response?: z.ZodType;
  handler(input: { payload: z.output<P>; auth: AuthContext }, services: Services): unknown;
}
export type ClientEvent<Services = unknown> = EventDefinition<Services, SocketAccess, z.ZodType>;

/** Gives `defineEvent` for one set of permissions and services. */
export const eventFactory =
  <Permission extends string, Services>() =>
  <P extends z.ZodType>(definition: EventDefinition<Services, SocketAccess<Permission>, P>): ClientEvent<Services> =>
    definition;
