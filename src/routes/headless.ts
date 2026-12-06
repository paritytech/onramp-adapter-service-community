import type { FastifyInstance } from 'fastify';

import type { HeadlessServices, RouteContext } from './context.js';
import { customerOf } from './customer-gate.js';
import { customerRoutes } from './customer.js';
import { orderRoutes } from './order.js';
import { readinessRoutes } from './readiness.js';

/** Every route that exists only while `meld.headless.enabled` is true. */
export function headlessRoutes(app: FastifyInstance, context: RouteContext, services: HeadlessServices): void {
  const customer = customerOf(context, services.auth);
  customerRoutes(app, context, services, customer);
  readinessRoutes(app, context, services, customer);
  orderRoutes(app, context, services, customer);
}
