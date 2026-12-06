import type { FastifyInstance } from 'fastify';

import { publicClientIp } from '../client-ip.js';
import { orderRequest } from '../contract/headless.js';
import type { HeadlessServices, RouteContext } from './context.js';
import type { CustomerOf } from './customer-gate.js';

/** The one headless operation that leads to a payment. The answer is never logged. */
export function orderRoutes(app: FastifyInstance, context: RouteContext, services: HeadlessServices, customerOf: CustomerOf): void {
  const { asCaller, subjectOf, parse } = context;
  const orders = services.orders(context.audit);

  app.post('/order', asCaller, async (request, reply) => {
    const caller = {
      subject: subjectOf(request),
      customerKeyHash: await customerOf(request),
      requestId: request.id,
      clientIpAddress: publicClientIp(request.ip),
    };
    return reply.send(await orders.place(caller, parse(orderRequest, request.body)));
  });
}
