import { withDatabase } from '../app/database.js';
import { deleteFile } from '../modules/files/files.service.js';
import { convertFile } from '../modules/slides/slides.service.js';
import { handle, schedule } from './define.js';

export const fileHandlers = [
  handle(deleteFile, (file, { files }) => files.delete(file)),
  handle(convertFile, (work, { slides }) => slides.convert(work)),
];

export const fileSchedules = [
  // Only the maintenance login can look in the trash, where a deleted column may still need its files.
  schedule('cleanup.files', { cron: '10 3 * * *' }, ({ config, files }) =>
    withDatabase(config, 'maintenance', (db) => files.removeLeftovers(db)),
  ),
];
