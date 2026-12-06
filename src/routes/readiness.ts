import type { FastifyInstance } from 'fastify';

import { publicClientIp } from '../client-ip.js';
import { kycRequest, readinessQuery, termsRequest } from '../contract/headless.js';
import type { HeadlessServices, RouteContext } from './context.js';
import type { CustomerOf } from './customer-gate.js';

/** What stands between a customer and an order with one provider, and the two steps the buyer takes here. */
export function readinessRoutes(app: FastifyInstance, { asCaller, parse }: RouteContext, { customers }: HeadlessServices, customerOf: CustomerOf): void {
  app.get('/readiness', asCaller, async (request, reply) => {
    const keyHash = await customerOf(request);
    const { provider, country, fiat, ...option } = parse(readinessQuery, request.query);
    const order = { ...option, countryCode: country, sourceCurrencyCode: fiat };
    return reply.send({ readiness: await customers.readiness(keyHash, provider, order) });
  });

  app.post('/readiness/terms', asCaller, async (request, reply) => {
    const keyHash = await customerOf(request);
    const { provider, codes } = parse(termsRequest, request.body);
    await customers.acceptTerms(keyHash, provider, codes, publicClientIp(request.ip));
    return reply.code(204).send();
  });

  /** The answer can hold the verification page of one buyer. It is never logged. */
  app.post('/readiness/kyc', asCaller, async (request, reply) => {
    const keyHash = await customerOf(request);
    return reply.send(await customers.startKyc(keyHash, parse(kycRequest, request.body).provider));
  });
}
