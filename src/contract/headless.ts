import { z } from 'zod';

import { Refusal } from '../contract.js';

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

/** `401`, apart from `UNAUTHORIZED`: the remedy is a new customer token, not a new personhood grant. */
export const customerUnauthorized = (detail: string) =>
  new Refusal(401, { tag: 'Other', value: { code: 'CUSTOMER_UNAUTHORIZED', message: 'Customer key not authorized.' } }, detail);
