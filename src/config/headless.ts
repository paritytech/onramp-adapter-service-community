import { z } from 'zod';

import { meldCode, secretSource } from './primitives.js';

/** Meld answers an older version with widget quotes and has no customer checklist. */
export const HEADLESS_MIN_API_VERSION = '2026-11-01';

export const headlessSchema = z
  .object({
    enabled: z.boolean().default(false),
    api_version: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'A Meld version is a date, YYYY-MM-DD.')
      .refine((version) => version >= HEADLESS_MIN_API_VERSION, {
        message: `Headless needs Meld-Version ${HEADLESS_MIN_API_VERSION} or later.`,
      })
      .default(HEADLESS_MIN_API_VERSION),
    /** The providers whose checkout the client can present. */
    providers: z.array(meldCode).default([]),
  })
  .strict()
  .prefault({});

export const customerSchema = z
  .object({
    /** Signs customer challenges and tokens. Separate from the personhood key. */
    token_key: secretSource,
    challenge_ttl_ms: z.number().int().min(1_000).max(300_000).default(60_000),
    token_ttl_s: z.number().int().min(30).max(3_600).default(900),
  })
  .strict();

interface HeadlessView {
  meld: { headless: z.output<typeof headlessSchema> };
  customer?: z.output<typeof customerSchema> | undefined;
}

/** Headless buy cannot run without a provider to quote and a key to recognise the customer. */
export function refineHeadless(cfg: HeadlessView, ctx: z.RefinementCtx): void {
  if (!cfg.meld.headless.enabled) return;
  if (cfg.meld.headless.providers.length === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['meld', 'headless', 'providers'],
      message: 'meld.headless.providers must name a provider when meld.headless.enabled is true.',
    });
  }
  if (cfg.customer === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['customer'],
      message: 'customer is required when meld.headless.enabled is true.',
    });
  }
}
