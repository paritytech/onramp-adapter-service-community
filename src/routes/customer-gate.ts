import type { FastifyRequest } from 'fastify';

import { customerUnauthorized } from '../contract/headless.js';
import type { CustomerAuth } from '../customer/auth.js';
import type { RouteContext } from './context.js';

export const CUSTOMER_TOKEN_HEADER = 'x-customer-token';

/** The customer key hash of a request, from the customer token of its caller. Refuses without one. */
export type CustomerOf = (request: FastifyRequest) => Promise<string>;

export const customerOf =
  ({ subjectOf }: RouteContext, auth: CustomerAuth): CustomerOf =>
  async (request) => {
    const token = request.headers[CUSTOMER_TOKEN_HEADER];
    if (typeof token !== 'string') throw customerUnauthorized('no customer token.');
    return auth.verify(subjectOf(request), token);
  };
