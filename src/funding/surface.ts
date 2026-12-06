import type { FundingState } from './state.js';

/** How a request is paid: the provider's widget, an embedded card form, or a bank transfer. */
export const SURFACES = ['widget', 'card', 'bank'] as const;

export type Surface = (typeof SURFACES)[number];

/** What a buyer copies into their bank to pay, by field name. The provider's account, never the buyer's. */
export type PaymentInstructions = Readonly<Record<string, string>>;

/** What a caller reads about how a request is paid. */
export interface PaymentDisclosure {
  surface: Surface;
  /** A bank order's details, only while its transfer is awaited and can still be sent. */
  paymentInstructions?: PaymentInstructions;
  /** The reference of a bank transfer. It stays after the end, so a late transfer can be traced. */
  paymentReference?: string;
}

interface Paid {
  surface: Surface;
  status: FundingState;
  payment_instructions?: PaymentInstructions | undefined;
}

/** `live` is the caller's rule for a surface that can still be paid. */
export function paymentDisclosure(record: Paid, live: boolean): PaymentDisclosure {
  const { surface, payment_instructions: instructions } = record;
  const reference = instructions?.reference;
  return {
    surface,
    ...(instructions !== undefined && live && record.status === 'session_opened' ? { paymentInstructions: instructions } : {}),
    ...(reference === undefined ? {} : { paymentReference: reference }),
  };
}
