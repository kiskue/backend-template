import type { Container } from '../app/container.js';
import type { Permission } from '../modules/roles/permissions.js';
import { eventFactory } from '../platform/realtime/define.js';

/** Describes something that an app may send over its socket: who may, what goes in, and what it does. */
export const defineEvent = eventFactory<Permission, Container>();
