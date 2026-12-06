import type { FastifyInstance } from 'fastify';

import { customerTokenRequest } from '../contract/headless.js';
import type { HeadlessServices, RouteContext } from './context.js';

/** The customer key handshake: a challenge, then a token for its signature. */
export function customerRoutes(app: FastifyInstance, { asCaller, subjectOf, parse }: RouteContext, { auth }: HeadlessServices): void {
  app.post('/customer/challenge', asCaller, async (request, reply) => reply.send(auth.challenge(subjectOf(request))));

  app.post('/customer/token', asCaller, async (request, reply) =>
    reply.send(await auth.redeem(subjectOf(request), parse(customerTokenRequest, request.body))),
  );
}
