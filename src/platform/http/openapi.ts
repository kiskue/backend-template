import { z } from 'zod';
import type { Route } from './route.js';
import type { UploadRule } from './upload.js';
import type { ApiVersion } from './versions.js';

type Json = Record<string, unknown>;
type DescribedRoute = Omit<Route, 'handler'>;

/** Builds the OpenAPI 3.1 description of one version from the same schemas that check the requests. */
export function buildOpenApi<Services>(version: ApiVersion<Services>, title: string): Json {
  const paths: Record<string, Json> = {};
  for (const route of version.routes) {
    const path = route.path.replace(/:(\w+)/g, '{$1}');
    (paths[path] ??= {})[route.method] = describe(route);
  }
  return {
    openapi: '3.1.0',
    info: { title, version: version.name },
    servers: [{ url: `/api/${version.name}` }],
    paths: Object.fromEntries(Object.entries(paths).sort(([a], [b]) => (a < b ? -1 : 1))),
    components: {
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'Mobile apps' },
        cookie: { type: 'apiKey', in: 'cookie', name: '__Host-access', description: 'Web front ends' },
      },
      schemas: { Error: errorSchema },
    },
  };
}

const errorSchema = {
  type: 'object',
  required: ['success', 'message', 'code', 'error', 'requestId'],
  properties: {
    success: { const: false },
    message: { type: 'string' },
    code: { type: 'string', description: 'Use this in code. The message can change' },
    error: { type: 'object' },
    errors: {
      type: 'array',
      items: {
        type: 'object',
        required: ['field', 'message'],
        properties: { field: { type: 'string' }, message: { type: 'string' } },
      },
    },
    requestId: { type: 'string' },
  },
};

const idempotencyKey = {
  name: 'Idempotency-Key',
  in: 'header',
  required: true,
  description:
    'A new random value for each new request, such as a UUID, and the same value when you send that request again. It then happens once, and you get the first answer again. 409: the first one is still being handled. 422: the key was used for another request',
  schema: { type: 'string', minLength: 16, maxLength: 100 },
};

function describe(route: DescribedRoute): Json {
  const { access } = route;
  const notes = typeof access === 'string' ? [] : [`Needs the \`${access.permission}\` permission.`];
  if (typeof access === 'object' && access.recentMfa) notes.push('Needs an MFA check from the last 5 minutes.');
  if (access === 'mfa-setup') notes.push('Also works before two-step sign-in is set up.');
  const parameters = [
    ...toParameters(route.params, 'path'),
    ...toParameters(route.query, 'query'),
    ...(route.idempotent ? [idempotencyKey] : []),
  ];
  return {
    operationId: operationId(route),
    summary: route.summary,
    ...(notes.length > 0 ? { description: notes.join(' ') } : {}),
    tags: [route.tag],
    security: access === 'public' ? [] : [{ bearer: [] }, { cookie: [] }],
    ...(parameters.length > 0 ? { parameters } : {}),
    ...(route.body || route.uploads ? { requestBody: requestBody(route) } : {}),
    responses: {
      [String(route.status ?? 200)]: {
        description: 'Success',
        content: route.file
          ? { [route.file]: { schema: { type: 'string', format: 'binary' } } }
          : { 'application/json': { schema: successSchema(route) } },
      },
      default: {
        description: 'Error',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
    },
  };
}

/** With files, a request is a form: the JSON in the part `data`, and each file in its own part. */
function requestBody({ body, uploads = {} }: DescribedRoute): Json {
  const files = Object.entries(uploads);
  const needsFile = files.some(([, rule]) => rule.required);
  const fields = body ? toSchema(body, 'input') : { type: 'object' };
  const required = needsFile || (body !== undefined && !body.safeParse({}).success);
  const json = {
    ...fields,
    properties: {
      ...(fields.properties as Json | undefined),
      ...Object.fromEntries(files.map(([name]) => [name, { type: 'null', description: 'null removes the file' }])),
    },
  };
  const form = {
    type: 'object',
    properties: {
      data: { ...json, description: 'The other fields, as JSON' },
      ...Object.fromEntries(files.map(([name, rule]) => [name, fileSchema(rule)])),
    },
    required: files.filter(([, rule]) => rule.required).map(([name]) => name),
  };
  return {
    required,
    content: {
      ...(needsFile ? {} : { 'application/json': { schema: files.length > 0 ? json : fields } }),
      ...(files.length > 0
        ? { 'multipart/form-data': { schema: form, encoding: { data: { contentType: 'application/json' } } } }
        : {}),
    },
  };
}

const fileSchema = ({ kind, maxMegabytes }: UploadRule): Json => ({
  type: 'string',
  format: 'binary',
  description: `${kind === 'image' ? 'JPEG, PNG, WebP or AVIF' : 'PDF, PPT or PPTX'}, at most ${maxMegabytes} MB`,
});

function successSchema(route: DescribedRoute): Json {
  const nextCursor = { type: ['string', 'null'] };
  return {
    type: 'object',
    required: ['success', 'message', 'data', ...(route.paged ? ['meta'] : [])],
    properties: {
      success: { const: true },
      message: { type: 'string' },
      data: toSchema(route.response, 'output'),
      ...(route.paged ? { meta: { type: 'object', required: ['nextCursor'], properties: { nextCursor } } } : {}),
    },
  };
}

function operationId(route: DescribedRoute): string {
  const words = route.path.split(/[/:_-]+/).filter(Boolean);
  return route.method + words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join('');
}

function toParameters(schema: z.ZodType | undefined, place: 'path' | 'query'): Json[] {
  if (!schema) return [];
  const { properties = {}, required = [] } = toSchema(schema, 'input') as {
    properties?: Record<string, Json>;
    required?: string[];
  };
  return Object.entries(properties).map(([name, property]) => ({
    name,
    in: place,
    required: place === 'path' || required.includes(name),
    schema: property,
  }));
}

export function toSchema(schema: z.ZodType, io: 'input' | 'output'): Json {
  const { $schema: _unused, ...json } = z.toJSONSchema(schema, {
    io,
    unrepresentable: 'any',
    override: ({ zodSchema, jsonSchema }) => {
      // Dates are sent as ISO 8601 text.
      if (zodSchema._zod.def.type === 'date') Object.assign(jsonSchema, { type: 'string', format: 'date-time' });
    },
  });
  return json;
}
