import type { Container } from '../app/container.js';
import type { Permission } from '../modules/roles/permissions.js';
import { routeFactory } from '../platform/http/route.js';

/** Describes one endpoint: who may use it, what goes in, what comes out, and what it does. */
export const defineRoute = routeFactory<Permission, Container>();
