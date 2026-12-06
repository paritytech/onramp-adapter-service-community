import { z } from 'zod';

import { meldCode } from '../config/primitives.js';
import { country, destinationCurrencyCode, fiat, paymentMethodType, Refusal, sourceAmount } from '../contract.js';

const base64Url = (bytes: number) => {
  const length = Math.ceil((bytes * 4) / 3);
  return z.string().regex(new RegExp(`^[A-Za-z0-9_-]{${String(length)}}$`), `Expected ${String(bytes)} bytes of base64url.`);
};

/** The body behind `POST /customer/token`: a challenge and the customer key's signature over it. */
export const customerTokenRequest = z
  .object({
    challenge: z.string().max(128).regex(/^[A-Za-z0-9_-]+$/, 'Expected a base64url challenge token.'),
    /** The sr25519 public key. */
    publicKey: base64Url(32),
    signature: base64Url(64),
  })
  .strict();

const name = z.string().trim().min(1).max(100);

/** The body behind `POST /customer`. Every field is optional: an empty body only makes sure the customer exists. */
export const customerProfile = z
  .object({
    firstName: name.optional(),
    lastName: name.optional(),
    dateOfBirth: z.iso.date().optional(),
    email: z.email().max(254).optional(),
  })
  .strict();

/** The query behind `GET /readiness`: one quote option, with the values the quote was asked with. */
export const readinessQuery = z
  .object({ provider: meldCode, country, fiat, sourceAmount, destinationCurrencyCode, paymentMethodType })
  .strict();

/** The body behind `POST /readiness/terms`: the documents the buyer was shown and accepted. */
export const termsRequest = z
  .object({ provider: meldCode, codes: z.array(z.string().regex(/^[A-Za-z0-9_:.-]{1,96}$/)).min(1).max(32) })
  .strict();

/** The body behind `POST /readiness/kyc`. */
export const kycRequest = z.object({ provider: meldCode }).strict();

/** `401`, apart from `UNAUTHORIZED`: the remedy is a new customer token, not a new personhood grant. */
export const customerUnauthorized = (detail: string) =>
  new Refusal(401, { tag: 'Other', value: { code: 'CUSTOMER_UNAUTHORIZED', message: 'Customer key not authorized.' } }, detail);
