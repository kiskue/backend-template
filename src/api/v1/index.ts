import type { Container } from '../../app/container.js';
import type { ApiVersion } from '../../platform/http/versions.js';
import { auditRoutes } from './audit.routes.js';
import { authRoutes } from './auth.routes.js';
import { documentRoutes } from './documents.routes.js'; // sample
import { meRoutes } from './me.routes.js';
import { notificationRoutes } from './notifications.routes.js';
import { orderRoutes } from './orders.routes.js'; // sample
import { paymentRoutes } from './payments.routes.js';
import { productRoutes } from './products.routes.js'; // sample
import { roleRoutes } from './roles.routes.js';
import { userRoutes } from './users.routes.js';

export const V1: ApiVersion<Container> = {
  name: 'v1',
  routes: [
    ...authRoutes,
    ...meRoutes,
    ...notificationRoutes,
    ...userRoutes,
    ...roleRoutes,
    ...auditRoutes,
    ...paymentRoutes,
    ...productRoutes, // sample
    ...orderRoutes, // sample
    ...documentRoutes, // sample
    // New modules go above this line
  ],
  // What apps may send over their socket, made with `defineEvent`
  events: [],
};
