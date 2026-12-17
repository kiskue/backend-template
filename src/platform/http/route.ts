import { Readable } from 'node:stream';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { FileChange, StoredUpload, UploadRules } from './upload.js';

/** The signed-in caller. */
export interface AuthContext {
  userId: string;
  sessionId: string;
  client: 'web' | 'mobile';
  permissions: ReadonlySet<string>;
  /** When this session last passed an MFA check. */
  mfaAt: Date | null;
  /** Their role needs two-step sign-in, but they haven't set it up yet. Until then they can do nothing else. */
  mfaSetupNeeded: boolean;
  /** When the access token stops working. A socket is closed at that moment. */
  tokenExpiresAt: Date;
}

export type Access<Permission extends string = string> =
  | 'public'
  | 'signed-in'
  /** Like `signed-in`, and also open to people who still have to set up two-step sign-in. */
  | 'mfa-setup'
  | { permission: Permission; /** Needs an MFA check from the last 5 minutes. */ recentMfa?: boolean };

type Output<Schema> = Schema extends z.ZodType ? z.output<Schema> : undefined;
type Uploads<Rules> = Rules extends UploadRules
  ? { [Name in keyof Rules]: Rules[Name] extends { required: true } ? StoredUpload : FileChange }
  : undefined;

export interface HandlerInput<A, P, Q, B, U, I> {
  params: Output<P>;
  query: Output<Q>;
  body: Output<B>;
  /** Files that were already checked and stored. They are removed again unless `files.attach` uses them. */
  uploads: Uploads<U>;
  auth: A extends 'public' ? null : AuthContext;
  /** Only for `idempotent` routes: the ID to give to the new record. */
  newId: I extends true ? string : undefined;
  req: Request;
  res: Response;
}

export interface Reply<Data = unknown> {
  data: Data;
  message?: string;
  /** Overrides the route's normal status, for example 202 instead of 200. */
  status?: number;
  /** For lists: pass to `?cursor=` to get the next page, or null on the last one. */
  nextCursor?: string | null;
  /** For files: the name it is saved under. */
  fileName?: string;
}

/** The `response` of a route that sends a file. */
export const FILE = z.instanceof(Readable);

export interface RouteDefinition<Services, A, R extends z.ZodType, P, Q, B, U, I> {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  path: `/${string}`;
  summary: string;
  tag: string;
  /** Required on purpose, so no route is open by accident. */
  access: A;
  params?: P;
  query?: Q;
  body?: B;
  /** Files that can be sent with the body, such as `{ image: IMAGE }`. */
  uploads?: U;
  /**
   * For what must not happen twice, such as a payment. Apps then have to send an `Idempotency-Key`, and a
   * repeated request gets the first answer again. Give the new record the ID in `newId`. Then it can't
   * exist twice, even if the server stops halfway.
   */
  idempotent?: I;
  /** Only the fields listed here are sent. */
  response: R;
  status?: number;
  paged?: boolean;
  /** Sends a file of this type, such as `text/csv`, instead of JSON. Goes with `response: FILE`. */
  file?: string;
  handler(input: HandlerInput<A, P, Q, B, U, I>, services: Services): Promise<Reply<z.input<R>>> | Reply<z.input<R>>;
}

/** A route with its schema types erased, as the router and the API docs see it. */
export interface Route<Services = unknown> extends Pick<
  RouteDefinition<Services, Access, z.ZodType, z.ZodType, z.ZodType, z.ZodType, UploadRules, boolean>,
  | 'method'
  | 'path'
  | 'summary'
  | 'tag'
  | 'access'
  | 'params'
  | 'query'
  | 'body'
  | 'uploads'
  | 'idempotent'
  | 'response'
  | 'status'
  | 'paged'
  | 'file'
> {
  handler(
    input: {
      params: unknown;
      query: unknown;
      body: unknown;
      uploads: unknown;
      auth: AuthContext | null;
      newId: string | undefined;
      req: Request;
      res: Response;
    },
    services: Services,
  ): Promise<Reply> | Reply;
}

/** Creates `defineRoute` for a project's own permission names and services. */
export function routeFactory<Permission extends string, Services>() {
  return <
    const A extends Access<Permission>,
    R extends z.ZodType,
    P extends z.ZodType | undefined = undefined,
    Q extends z.ZodType | undefined = undefined,
    B extends z.ZodType | undefined = undefined,
    const U extends UploadRules | undefined = undefined,
    const I extends true | undefined = undefined,
  >(
    definition: RouteDefinition<Services, A, R, P, Q, B, U, I>,
  ): Route<Services> => definition;
}
