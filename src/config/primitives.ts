import { z } from 'zod';

/** Where a credential is read from. */
export const secretSource = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('file'), path: z.string().min(1) }).strict(),
  z.object({ mode: z.literal('env'), var: z.string().min(1) }).strict(),
]);

/**
 * A Meld code. Uppercase letters, digits and `_`, which is every code Meld has shipped; anything
 * else is a typo that would otherwise reach a locked checkout field.
 */
export const meldCode = z.string().regex(/^[A-Z0-9_]{2,32}$/, 'A Meld code is uppercase letters, digits and "_".');
