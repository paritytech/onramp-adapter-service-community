import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';

import type { AuditLog } from '../audit.js';
import type { Subject } from '../auth.js';
import type { CallerGate } from '../caller.js';
import type { CustomerAuth } from '../customer/auth.js';
import type { CustomerService } from '../customer/service.js';
import type { OrderService } from '../order/place.js';

/** What a route module needs from the server that registers it. */
export interface RouteContext {
  /** The gate pair every authenticated route carries. */
  asCaller: { onRequest: CallerGate['identify']; preHandler: CallerGate['enforce'] };
  subjectOf: (request: FastifyRequest) => Subject;
  /** Parse or refuse as a malformed request. */
  parse: <T>(schema: z.ZodType<T>, body: unknown) => T;
  audit: AuditLog;
}

/** The services behind the headless routes. Absent while `meld.headless.enabled` is false. */
export interface HeadlessServices {
  auth: CustomerAuth;
  customers: Pick<CustomerService, 'register' | 'readiness' | 'acceptTerms' | 'startKyc'>;
  /** Built per server, because the audit record is written through the server's logger. */
  orders: (audit: AuditLog) => Pick<OrderService, 'place'>;
}
