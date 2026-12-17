import { z } from 'zod';
import {
  CATEGORIES,
  type Language,
  LANGUAGES,
  OPTIONAL_CATEGORIES,
  type OptionalCategory,
} from '../../modules/notifications/define.js';
import type { Notification } from '../../modules/notifications/notification.entity.js';
import { decodeCursor, idParams, pageQuery, toPage, UUID_CURSOR } from '../../platform/http/validate.js';
import { defineRoute } from '../define-route.js';
import { lineOfText, nothing } from './fields.js';

const entrySchema = z.object({
  id: z.uuid(),
  category: z.enum(CATEGORIES),
  title: z.string(),
  text: z.string(),
  target: z
    .object({ screen: z.string(), id: z.uuid().nullable() })
    .describe('What a tap opens. When your app does not know the screen, keep the inbox open'),
  readAt: z.date().nullable(),
  createdAt: z.date(),
});

const toEntry = ({ texts, screen, targetId, ...entry }: Notification, language: Language) => ({
  ...entry,
  ...(texts[language] ?? texts.en),
  target: { screen, id: targetId },
});

const deviceParams = z.strictObject({
  deviceId: z.uuid().describe('Your app makes it once, and keeps it until the app is removed'),
});
/** Expo refuses a whole group of messages when one token has another form. */
const pushTokenField = z
  .string()
  .max(250)
  .regex(/^Expo(nent)?PushToken\[[\w+/=:.-]+\]$/, 'This is not a push token of Expo');
const choicesOf = <Field extends z.ZodType>(field: Field) =>
  z.object(Object.fromEntries(OPTIONAL_CATEGORIES.map((name) => [name, field])) as Record<OptionalCategory, Field>);

const tag = 'Notifications';

export const notificationRoutes = [
  defineRoute({
    method: 'get',
    path: '/me/notifications',
    summary: 'Your inbox, newest first. Entries are deleted after 90 days',
    tag,
    access: 'signed-in',
    query: pageQuery.extend({ language: z.enum(LANGUAGES).default('en') }),
    response: z.array(entrySchema),
    paged: true,
    async handler({ query: { cursor, limit, language }, auth }, { inbox }) {
      const rows = await inbox.list(auth.userId, { limit, before: decodeCursor(cursor, UUID_CURSOR) });
      const { data, nextCursor } = toPage(rows, limit, (entry) => entry.id);
      return { data: data.map((entry) => toEntry(entry, language)), nextCursor };
    },
  }),

  defineRoute({
    method: 'get',
    path: '/me/notifications/unread-count',
    summary: 'How many entries of your inbox are unread, for the number on the app',
    tag,
    access: 'signed-in',
    response: z.object({ count: z.int() }),
    async handler({ auth }, { inbox }) {
      return { data: { count: await inbox.countUnread(auth.userId) } };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/me/notifications/:id/read',
    summary: 'Mark an entry of your inbox as read',
    tag,
    access: 'signed-in',
    params: idParams,
    response: nothing,
    async handler({ params, auth }, { inbox }) {
      await inbox.markRead(auth.userId, params.id);
      return { data: null };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/me/notifications/read-all',
    summary: 'Mark your whole inbox as read',
    tag,
    access: 'signed-in',
    body: z.strictObject({
      upTo: z
        .uuid()
        .optional()
        .describe('The newest entry that your app has shown. Whatever arrived after it stays unread'),
    }),
    response: nothing,
    async handler({ body, auth }, { inbox }) {
      await inbox.markAllRead(auth.userId, body.upTo);
      return { data: null };
    },
  }),

  defineRoute({
    method: 'put',
    path: '/me/devices/:deviceId',
    summary:
      'Get pushes on this phone. Send it after each sign-in, at every start of the app, and when a value changes',
    tag,
    access: 'signed-in',
    params: deviceParams,
    body: z.strictObject({
      pushToken: pushTokenField,
      platform: z.enum(['android', 'ios']),
      appVersion: lineOfText(40),
      language: z.enum(LANGUAGES).describe('Of the pushes on this phone'),
    }),
    response: nothing,
    async handler({ params, body, auth }, { pushSettings }) {
      await pushSettings.register(auth, params.deviceId, body);
      return { data: null };
    },
  }),

  defineRoute({
    method: 'delete',
    path: '/me/devices/:deviceId',
    summary: 'Get no more pushes on this phone. Signing out does the same',
    tag,
    access: 'signed-in',
    params: deviceParams,
    response: nothing,
    async handler({ params, auth }, { pushSettings }) {
      await pushSettings.remove(auth.userId, params.deviceId);
      return { data: null };
    },
  }),

  defineRoute({
    method: 'get',
    path: '/me/notification-preferences',
    summary: 'What you get a push for. Messages about security always arrive',
    tag,
    access: 'signed-in',
    response: choicesOf(z.boolean()),
    async handler({ auth }, { pushSettings }) {
      return { data: await pushSettings.choices(auth.userId) };
    },
  }),

  defineRoute({
    method: 'put',
    path: '/me/notification-preferences',
    summary: 'Choose what you get a push for. Everything still arrives in the inbox',
    tag,
    access: 'signed-in',
    body: choicesOf(z.boolean().optional().describe('Left out: stays as it is')).strict(),
    response: choicesOf(z.boolean()),
    async handler({ body, auth }, { pushSettings }) {
      await pushSettings.choose(auth, body);
      return { data: await pushSettings.choices(auth.userId) };
    },
  }),
];
