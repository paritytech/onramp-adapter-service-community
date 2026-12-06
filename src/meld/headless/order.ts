import { z } from 'zod';

import { upstreamUnavailable } from '../../contract.js';
import type { PaymentInstructions } from '../../funding/surface.js';
import { toEpochMillis } from '../time.js';
import { readMeld, type MeldSend } from '../transport.js';

export interface OrderRequest {
  /** The funding id. Sent as `externalOrderId` and as the idempotency key, so a repeat returns the first order. */
  reference: string;
  customerId: string;
  provider: string;
  paymentMethodType: string;
  countryCode: string;
  sourceAmount: string;
  sourceCurrencyCode: string;
  destinationCurrencyCode: string;
  walletAddress: string;
  /** The buyer's public address. Some providers decline an order without it. */
  clientIpAddress?: string | undefined;
}

export type HeadlessOrder =
  /** `checkout` is Meld's order as sent, for its SDK to mount. It holds a short-lived credential: never log or store it. */
  | { surface: 'card'; orderId: string; checkout: Readonly<Record<string, unknown>> }
  | { surface: 'bank'; orderId: string; instructions: PaymentInstructions; expiresAt: number | undefined };

const ORDER = '/crypto/order/headless/onramp';

const placed = z
  .object({
    id: z.string().min(1),
    responseKind: z.string(),
    paymentMethodResponseDetails: z.record(z.string(), z.unknown()),
    expiresAt: z.union([z.string(), z.number()]).nullish(),
  })
  .loose();

const texts = (values: readonly unknown[]): string[] => values.filter((value): value is string => typeof value === 'string' && value !== '');

/** Bank details by field name. A nested block, such as an address, becomes one line. */
function instructionsOf(details: Record<string, unknown>): PaymentInstructions {
  const lines = Object.entries(details).map(([key, value]): [string, string] => [
    key,
    texts(typeof value === 'object' && value !== null ? Object.values(value) : [value]).join(', '),
  ]);
  return Object.fromEntries(lines.filter(([, line]) => line !== ''));
}

/** `sent` is the same answer with Meld's JSON types: its SDK refuses an order whose numbers came as text. */
function readOrder(body: unknown, sent: unknown): HeadlessOrder {
  const order = readMeld(placed, body, 'headless order');
  if (order.responseKind === 'SESSION') {
    return { surface: 'card', orderId: order.id, checkout: sent as Readonly<Record<string, unknown>> };
  }
  if (order.responseKind === 'RECEIVING_BANK_DETAILS') {
    const instructions = instructionsOf(order.paymentMethodResponseDetails);
    if (Object.keys(instructions).length === 0) throw upstreamUnavailable('Meld returned a bank order without bank details.');
    return { surface: 'bank', orderId: order.id, instructions, expiresAt: toEpochMillis(order.expiresAt) };
  }
  throw upstreamUnavailable(`Meld returned a headless order of an unknown kind: ${order.responseKind}`);
}

export class MeldHeadlessOrders {
  constructor(private readonly send: MeldSend) {}

  /** A failure is a `MeldHttpError` or an upstream refusal; `orderRefusal` says which outcome it is. */
  async place(request: OrderRequest): Promise<HeadlessOrder> {
    const { body, sent } = await this.send.asSent(
      'POST',
      ORDER,
      {
        customerId: request.customerId,
        externalOrderId: request.reference,
        serviceProvider: request.provider,
        paymentMethodType: request.paymentMethodType,
        countryCode: request.countryCode,
        sourceAmount: request.sourceAmount,
        sourceCurrencyCode: request.sourceCurrencyCode,
        destinationCurrencyCode: request.destinationCurrencyCode,
        destinationWalletAddress: request.walletAddress,
        clientIpAddress: request.clientIpAddress,
      },
      request.reference,
    );
    return readOrder(body, sent);
  }
}
