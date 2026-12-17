import { z } from 'zod';
import type { Document } from '../../modules/documents/document.entity.js';
import type { FilesService } from '../../modules/files/files.service.js';
import { invalidField } from '../../platform/errors.js';
import { DOCUMENT } from '../../platform/http/upload.js';
import { decodeCursor, idParams, pageQuery, toPage, UUID_CURSOR } from '../../platform/http/validate.js';
import { defineRoute } from '../define-route.js';
import { fileSchema, lineOfText, nothing, slidesSchema } from './fields.js';

const documentSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  file: fileSchema.nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
const documentBody = z.strictObject({ title: lineOfText(150) });

const toDocument = async (document: Document, files: FilesService) => ({
  ...document,
  file: await files.document(document.file),
});

const tag = 'Documents';

export const documentRoutes = [
  defineRoute({
    method: 'get',
    path: '/documents',
    summary: 'List your documents, newest first',
    tag,
    access: 'signed-in',
    query: pageQuery,
    response: z.array(documentSchema),
    paged: true,
    async handler({ query: { cursor, limit }, auth }, { documents, files }) {
      const rows = await documents.list(auth.userId, { limit, before: decodeCursor(cursor, UUID_CURSOR) });
      const { data, nextCursor } = toPage(rows, limit, (document) => document.id);
      return { data: await Promise.all(data.map((document) => toDocument(document, files))), nextCursor };
    },
  }),

  defineRoute({
    method: 'get',
    path: '/documents/:id',
    summary: 'See one of your documents, with a link to download it',
    tag,
    access: 'signed-in',
    params: idParams,
    response: documentSchema,
    async handler({ params, auth }, { documents, files }) {
      return { data: await toDocument(await documents.get(auth.userId, params.id), files) };
    },
  }),

  defineRoute({
    method: 'get',
    path: '/documents/:id/slides',
    summary: 'The pages of a document as images. While `status` is waiting, ask again every few seconds',
    tag,
    access: 'signed-in',
    params: idParams,
    response: slidesSchema,
    async handler({ params, auth }, { documents }) {
      return { data: await documents.slidesOf(auth.userId, params.id) };
    },
  }),

  defineRoute({
    method: 'post',
    path: '/documents',
    summary: 'Add a PDF, PPT or PPTX',
    tag,
    access: 'signed-in',
    body: documentBody,
    uploads: { file: { ...DOCUMENT, required: true } },
    response: documentSchema,
    status: 201,
    async handler({ body, uploads, auth }, { documents, files }) {
      const id = await documents.create(auth.userId, body.title, uploads.file);
      return { data: await toDocument(await documents.get(auth.userId, id), files), message: 'Saved' };
    },
  }),

  defineRoute({
    method: 'patch',
    path: '/documents/:id',
    summary: 'Change a document. A new file replaces the old one',
    tag,
    access: 'signed-in',
    params: idParams,
    body: documentBody.partial(),
    uploads: { file: DOCUMENT },
    response: documentSchema,
    async handler({ params, body, uploads, auth }, { documents, files }) {
      if (uploads.file === null) throw invalidField('file', 'A document needs a file. Delete the document instead');
      await documents.update(auth.userId, params.id, body, uploads.file);
      return { data: await toDocument(await documents.get(auth.userId, params.id), files), message: 'Saved' };
    },
  }),

  defineRoute({
    method: 'delete',
    path: '/documents/:id',
    summary: 'Delete a document and its file',
    tag,
    access: 'signed-in',
    params: idParams,
    response: nothing,
    async handler({ params, auth }, { documents }) {
      await documents.remove(auth.userId, params.id);
      return { data: null, message: 'Deleted' };
    },
  }),
];
