import { utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Column, Entity, In, JoinColumn, ManyToOne } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineRoute } from '../../../src/api/define-route.js';
import { imageSchema } from '../../../src/api/v1/fields.js';
import { V1 } from '../../../src/api/v1/index.js';
import type { Container } from '../../../src/app/container.js';
import { withDatabase } from '../../../src/app/database.js';
import { StoredFile } from '../../../src/modules/files/file.entity.js';
import { BaseEntity } from '../../../src/platform/db/base-entity.js';
import { UUID } from '../../../src/platform/db/columns.js';
import { inTransaction, lockById } from '../../../src/platform/db/transaction.js';
import { notFound } from '../../../src/platform/errors.js';
import { IMAGE } from '../../../src/platform/http/upload.js';
import { idParams } from '../../../src/platform/http/validate.js';
import { newFileName } from '../../../src/platform/storage/storage.js';
import { type Call, createTestApi, type TestApi } from '../../support/api.js';
import { photo } from '../../support/files.js';
import { until } from '../../support/jobs.js';

/** A table of its own, so these tests keep working when a project deletes the sample. */
@Entity('posters')
class Poster extends BaseEntity {
  @Column({ type: 'varchar', length: 50 })
  name!: string;

  @Column({ ...UUID, nullable: true, unique: true })
  imageId!: string | null;

  @ManyToOne(() => StoredFile)
  @JoinColumn({ name: 'imageId' })
  image?: StoredFile | null;
}

const posterSchema = z.object({ id: z.uuid(), name: z.string(), image: imageSchema.nullable() });
const body = z.strictObject({ name: z.string() });
const shared = { tag: 'Test', access: 'signed-in' } as const;

async function show({ db, files }: Container, id: string) {
  const poster = await db.getRepository(Poster).findOneOrFail({ where: { id }, relations: { image: true } });
  return { data: { ...poster, image: await files.image(poster.image) } };
}
const routes = [
  ...V1.routes,
  defineRoute({
    ...shared,
    method: 'post',
    path: '/posters',
    summary: 'Add',
    body,
    uploads: { image: IMAGE },
    response: posterSchema,
    status: 201,
    async handler({ body, uploads }, app) {
      const poster = Object.assign(new Poster(), body);
      await inTransaction(app.db, async (tx) => {
        await app.files.set(tx, poster, 'imageId', uploads.image);
        await tx.save(poster);
      });
      return show(app, poster.id);
    },
  }),
  defineRoute({
    ...shared,
    method: 'get',
    path: '/posters/:id',
    summary: 'See',
    params: idParams,
    response: posterSchema,
    handler: ({ params }, app) => show(app, params.id),
  }),
  defineRoute({
    ...shared,
    method: 'patch',
    path: '/posters/:id',
    summary: 'Change',
    params: idParams,
    body: body.partial(),
    uploads: { image: IMAGE },
    response: posterSchema,
    async handler({ params, body, uploads }, app) {
      await inTransaction(app.db, async (tx) => {
        const poster = await lockById(tx, Poster, params.id);
        if (!poster) throw notFound('Poster');
        Object.assign(poster, body);
        await app.files.set(tx, poster, 'imageId', uploads.image);
        await tx.save(poster);
      });
      return show(app, params.id);
    },
  }),
  defineRoute({
    ...shared,
    method: 'delete',
    path: '/posters/:id',
    summary: 'Delete',
    params: idParams,
    response: z.null(),
    async handler({ params }, app) {
      await inTransaction(app.db, async (tx) => {
        const poster = await lockById(tx, Poster, params.id);
        if (!poster) throw notFound('Poster');
        await app.files.set(tx, poster, 'imageId', null);
        await tx.remove(poster);
      });
      return { data: null };
    },
  }),
];

type Shown = z.infer<typeof posterSchema>;
const HOUR = 3_600_000;

let api: TestApi;
let as: Call;

beforeAll(async () => {
  api = await createTestApi({}, { versions: [{ name: 'v1', routes }], tables: [Poster] });
  as = await api.phone(await api.person());
});
beforeEach(async () => {
  await api.resetLimits();
  await api.app.admin.query('DELETE FROM outbox_messages; DELETE FROM posters; DELETE FROM files');
  for (const name of await stored()) await api.container.storage.remove(name);
});
afterAll(() => api.stop());

/** Sends a form with an image, the way an app does. */
const send = (method: 'post' | 'patch', path: string, image: Buffer, fields: object = {}) =>
  as(method, path).field('data', JSON.stringify(fields)).attach('image', image, 'Kapé ng Niña.jpg');
const dataOf = (res: { body: unknown }) => (res.body as { data: Shown }).data;

async function addPoster(image?: Buffer): Promise<Shown> {
  image ??= await photo();
  return dataOf(await send('post', '/posters', image, { name: 'Kape' }).expect(201));
}
const open = async (id: string) => dataOf(await as('get', `/posters/${id}`).expect(200));

/** The names of all files that are really stored. */
async function stored(): Promise<string[]> {
  const names: string[] = [];
  for await (const { name } of api.container.storage.list()) names.push(name);
  return names.sort();
}
const nameIn = (poster: Shown) => new URL(poster.image?.url ?? '').pathname.split('/').at(-1) ?? '';

/** After the request, the worker and the cleaning up are done. */
async function settled(expected: string[]): Promise<void> {
  await api.runJobs();
  await until(async () => (await stored()).join() === [...expected].sort().join(), `only ${expected.join()} is stored`);
  const rows = await api.container.db.getRepository(StoredFile).find();
  expect(rows.map((row) => row.name).sort()).toEqual([...expected].sort());
}

describe('the image of a record', () => {
  it('is stored with it, shown with its size, and deleted with it', async () => {
    const poster = await addPoster(await photo({ width: 400, height: 200, orientation: 6 }));
    expect(poster.image).toMatchObject({ width: 200, height: 400 });
    await settled([nameIn(poster)]);
    await as('delete', `/posters/${poster.id}`).expect(200);
    await settled([]);
  });

  it('is replaced by a new one, and the old file is deleted', async () => {
    const before = await addPoster();
    const after = dataOf(await send('patch', `/posters/${before.id}`, await photo()).expect(200));
    expect(after.image?.id).not.toBe(before.image?.id);
    // Until the worker has been there, pages that are already open can still show the old one.
    expect(await stored()).toHaveLength(2);
    await settled([nameIn(after)]);
  });

  it('stays when the same file is sent again, and nothing extra is stored', async () => {
    const image = await photo();
    const before = await addPoster(image);
    const after = dataOf(await send('patch', `/posters/${before.id}`, image, { name: 'Tsaa' }).expect(200));
    expect(after).toMatchObject({ name: 'Tsaa', image: { id: before.image?.id } });
    await settled([nameIn(before)]);
  });

  it('stays when an edit does not mention it', async () => {
    const before = await addPoster();
    const after = dataOf(await as('patch', `/posters/${before.id}`, { name: 'Kape Barako' }).expect(200));
    expect(after).toMatchObject({ name: 'Kape Barako', image: { id: before.image?.id } });
    await settled([nameIn(before)]);
  });

  it('is removed with null', async () => {
    const before = await addPoster();
    const after = dataOf(await as('patch', `/posters/${before.id}`, { image: null }).expect(200));
    expect(after.image).toBeNull();
    await settled([]);
  });

  it('stays when saving the edit fails, and the new file is cleaned up', async () => {
    const before = await addPoster();
    await api.app.admin.query("ALTER TABLE posters ADD CONSTRAINT refuse CHECK (name <> 'Refused')");
    await send('patch', `/posters/${before.id}`, await photo(), { name: 'Refused' }).expect(500);
    await api.app.admin.query('ALTER TABLE posters DROP CONSTRAINT refuse');
    expect(await open(before.id)).toMatchObject({ name: 'Kape', image: { id: before.image?.id } });
    await settled([nameIn(before)]);
  });

  it('is not stored for a record that does not exist', async () => {
    const nobody = '019b2500-0000-7000-8000-000000000000';
    await send('patch', `/posters/${nobody}`, await photo()).expect(404);
    await settled([]);
  });

  it('is the last one sent when many edits arrive together, and only that file is left', async () => {
    const { id } = await addPoster();
    const images = await Promise.all([1, 2, 3, 4, 5, 6].map(() => photo()));
    const answers = await Promise.all(images.map((image) => send('patch', `/posters/${id}`, image)));
    expect(answers.map((res) => res.status)).toEqual([200, 200, 200, 200, 200, 200]);
    await settled([nameIn(await open(id))]);
  });

  it('is written to the audit trail, without the name that the sender gave the file [ISO 8.15]', async () => {
    const poster = await addPoster();
    await as('delete', `/posters/${poster.id}`).expect(200);
    await api.runJobs();
    const imageId = poster.image?.id ?? '';
    const entries = await api.app.history({ entityId: In([poster.id, imageId]) });
    expect(entries.map(({ entity, action }) => `${entity ?? ''} ${action}`)).toEqual([
      'files create',
      'posters create',
      'posters delete',
      'files delete',
    ]);
    expect(JSON.stringify(entries)).not.toContain('Niña');
    // The deleted record still shows which image it had.
    expect(JSON.stringify(entries[2]?.changes)).toContain(imageId);
  });
});

describe('protection against mistakes in the code', () => {
  it('never deletes a file that a record still uses', async () => {
    const poster = await addPoster();
    const file = { id: poster.image?.id ?? '', name: nameIn(poster) };
    await expect(api.container.files.delete(file)).rejects.toMatchObject({ code: 'ER_ROW_IS_REFERENCED_2' });
    await settled([file.name]);
  });

  it('refuses a column without a relation, because the nightly cleanup would miss it', async () => {
    const { db, files } = api.container;
    const work = inTransaction(db, (tx) => files.set(tx, new Poster(), 'name', null));
    await expect(work).rejects.toThrow('posters.name needs a @ManyToOne relation to StoredFile');
  });
});

describe('the nightly cleanup', () => {
  const tomorrow = () => new Date(Date.now() + 25 * HOUR);
  const removeLeftovers = (now?: Date) =>
    withDatabase(api.app.config, 'maintenance', (db) => api.container.files.removeLeftovers(db, now));

  async function stray(hoursOld: number): Promise<string> {
    const name = newFileName('webp');
    const path = join(api.container.config.storage.tempFolder, name);
    await writeFile(path, 'x');
    const time = new Date(Date.now() - hoursOld * HOUR);
    await utimes(path, time, time);
    await api.container.storage.save(name, path);
    return name;
  }

  it('deletes stored files that no record knows, but only after 24 hours', async () => {
    const poster = await addPoster();
    const [fresh] = [await stray(23), await stray(25)];
    expect(await removeLeftovers()).toEqual({ records: 0, files: 1, uploads: 0 });
    expect(await stored()).toEqual([nameIn(poster), fresh].sort());
    expect(await removeLeftovers(tomorrow())).toEqual({ records: 0, files: 1, uploads: 0 });
    await settled([nameIn(poster)]);
  });

  it('deletes files whose record is gone, even when the code forgot to', async () => {
    const poster = await addPoster();
    await api.app.admin.query('DELETE FROM posters WHERE id = ?', [poster.id]);
    expect(await removeLeftovers()).toEqual({ records: 0, files: 0, uploads: 0 });
    expect(await removeLeftovers(tomorrow())).toEqual({ records: 1, files: 0, uploads: 0 });
    await settled([]);
  });

  it('keeps the files of columns that are no longer in the code, also those in the trash [ISO 8.10]', async () => {
    const { admin, config } = api.app;
    const [kept, trashed] = [await addPoster(), await addPoster()];
    await addPoster();
    const inTrash = `${config.db.trashName}.20261216_093000_posters__imageId`;
    // What is left after db:sync: a table that nobody deleted, and the copy of a deleted column.
    await admin.query('CREATE TABLE old_posters AS SELECT imageId FROM posters WHERE id = ?', [kept.id]);
    await admin.query(`CREATE TABLE ${inTrash} AS SELECT id, imageId FROM posters WHERE id = ?`, [trashed.id]);
    await admin.query('DELETE FROM posters');
    expect(await removeLeftovers(tomorrow())).toMatchObject({ records: 1 });
    await settled([nameIn(kept), nameIn(trashed)]);
    await admin.query(`DROP TABLE old_posters, ${inTrash}`);
    expect(await removeLeftovers(tomorrow())).toMatchObject({ records: 2 });
    await settled([]);
  });

  it('deletes uploads that were never finished', async () => {
    const { tempFolder } = api.container.config.storage;
    await writeFile(join(tempFolder, 'fresh'), 'x');
    await writeFile(join(tempFolder, 'old'), 'x');
    const time = new Date(Date.now() - 25 * HOUR);
    await utimes(join(tempFolder, 'old'), time, time);
    expect((await removeLeftovers()).uploads).toBe(1);
    expect((await removeLeftovers(tomorrow())).uploads).toBe(1);
  });

  it('deletes nothing when suddenly many files look unused, for example after restoring an old database', async () => {
    const names = await Promise.all(Array.from({ length: 21 }, () => stray(25)));
    await expect(removeLeftovers()).rejects.toThrow('21 of 21 files belong to no record, so nothing was deleted');
    expect(await stored()).toEqual([...names].sort());
  });
});
