import { z } from 'zod';

import { readMeld, type MeldSend } from '../transport.js';

export const STEP_STATUSES = ['required', 'pending', 'satisfied', 'blocked', 'unknown'] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

/** The step types this service acts on. Meld can add types; any other one is kept as it came. */
export const STEP_TYPE = {
  route: 'ORDER_ROUTE',
  agreement: 'AGREEMENT',
  details: 'CUSTOMER_DETAILS',
  kyc: 'MELD_KYC',
  share: 'PROVIDER_KYC_SHARE',
  questions: 'PROVIDER_EXTRA_FIELDS',
  review: 'PROVIDER_REVIEW',
} as const;

export interface MissingField {
  /** Absent for a field Meld has no key for. */
  key: string | undefined;
  label: string | undefined;
  /** Who can supply it: `INTEGRATOR`, `SUMSUB` or `PROVIDER`. */
  source: string | undefined;
}

export interface ChecklistStep {
  type: string;
  code: string;
  status: StepStatus;
  /** False for a step that runs inside the order: it never holds the order back. */
  beforeOrder: boolean;
  dependsOn: readonly string[];
  /** Meld's `action.type`, e.g. `CALL` or `WAIT`. Absent on a step with nothing to do. */
  action: string | undefined;
  /** The document of an agreement. */
  url: string | undefined;
  reason: string | undefined;
  missingFields: readonly MissingField[];
}

export interface Checklist {
  /** Absent when Meld cannot tell; order creation then decides. */
  eligible: boolean | undefined;
  steps: readonly ChecklistStep[];
}

/** The order the checklist is read for; the same values the quote was asked with. */
export interface ChecklistOrder {
  paymentMethodType: string;
  sourceCurrencyCode: string;
  sourceAmount: string;
  destinationCurrencyCode: string;
  countryCode: string;
}

const step = z
  .object({
    type: z.string(),
    code: z.string(),
    status: z.string(),
    timing: z.string().nullish(),
    dependsOn: z.array(z.string()).nullish(),
    action: z.object({ type: z.string() }).loose().nullish(),
    url: z.string().nullish(),
    reason: z.string().nullish(),
    missingFields: z
      .array(z.object({ key: z.string().nullish(), label: z.string().nullish(), source: z.string().nullish() }).loose())
      .nullish(),
  })
  .loose();

const response = z.object({ eligible: z.boolean().nullish(), requirements: z.array(step) }).loose();

/** A status Meld adds later is never read as satisfied. */
const toStatus = (raw: string): StepStatus => {
  const status = raw.toLowerCase();
  return (STEP_STATUSES as readonly string[]).includes(status) ? (status as StepStatus) : 'unknown';
};

const toStep = (raw: z.infer<typeof step>): ChecklistStep => ({
  type: raw.type,
  code: raw.code,
  status: toStatus(raw.status),
  beforeOrder: raw.timing !== 'ORDER_CONTINUATION',
  dependsOn: raw.dependsOn ?? [],
  action: raw.action?.type,
  url: raw.url ?? undefined,
  reason: raw.reason ?? undefined,
  missingFields: (raw.missingFields ?? []).map((field) => ({
    key: field.key ?? undefined,
    label: field.label ?? undefined,
    source: field.source ?? undefined,
  })),
});

export class MeldChecklist {
  constructor(private readonly send: MeldSend) {}

  /** Everything between this customer and an accepted order with `provider`. */
  async read(customerId: string, provider: string, order: ChecklistOrder): Promise<Checklist> {
    const query = new URLSearchParams({ customerId, ...order });
    const path = `/crypto/onramp/${encodeURIComponent(provider)}/requirements?${query.toString()}`;
    const parsed = readMeld(response, await this.send('GET', path), 'checklist');
    return { eligible: parsed.eligible ?? undefined, steps: parsed.requirements.map(toStep) };
  }
}
