/** How a request is paid: the provider's widget, an embedded card form, or a bank transfer. */
export const SURFACES = ['widget', 'card', 'bank'] as const;

export type Surface = (typeof SURFACES)[number];

/** What a buyer copies into their bank to pay, by field name. The provider's account, never the buyer's. */
export type PaymentInstructions = Readonly<Record<string, string>>;
