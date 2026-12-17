import type { Container } from '../app/container.js';
import { jobFactory } from '../platform/jobs/define.js';

/** `handle` says what to do for a saved job, `schedule` for work at fixed times. */
export const { handle, schedule } = jobFactory<Container>();
