import type { FastifyInstance } from 'fastify';

import { customerProfile, customerTokenRequest } from '../contract/headless.js';
import type { HeadlessServices, RouteContext } from './context.js';
import type { CustomerOf } from './customer-gate.js';

/** The customer key handshake, and the customer the key stands for. */
export function customerRoutes(app: FastifyInstance, { asCaller, subjectOf, parse }: RouteContext, services: HeadlessServices, customerOf: CustomerOf): void {
  const { auth, customers } = services;

  app.post('/customer/challenge', asCaller, async (request, reply) => reply.send(auth.challenge(subjectOf(request))));

  app.post('/customer/token', asCaller, async (request, reply) =>
    reply.send(await auth.redeem(subjectOf(request), parse(customerTokenRequest, request.body))),
  );

  /** The body is identity data. It goes to Meld and is never logged or stored. */
  app.post('/customer', asCaller, async (request, reply) => {
    const keyHash = await customerOf(request);
    await customers.register(keyHash, parse(customerProfile, request.body));
    return reply.code(204).send();
  });
}
