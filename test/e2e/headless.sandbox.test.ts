/**
 * Contract test against the Meld sandbox: one headless bank buy, from quote to `settled`.
 *
 * Test-only. No money moves: the payment is made by Meld's sandbox simulator. It runs only with
 * `MELD_SANDBOX_KEY` (a sandbox key) and `MELD_SANDBOX_CUSTOMER_ID` (a Meld customer whose
 * identity the sandbox has approved) in the environment, and it makes one order per run.
 */
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';

import { withOrders } from '../../src/funding/observe-headless.js';
import type { FundingState } from '../../src/funding/state.js';
import { tick } from '../../src/funding/worker.js';
import { MeldClient } from '../../src/meld/client.js';
import { MeldHeadlessOrders, type HeadlessOrder, type OrderRequest } from '../../src/meld/headless/order.js';
import { MeldHeadlessQuotes } from '../../src/meld/headless/quote.js';
import { MeldOrderTransactions } from '../../src/meld/headless/transactions.js';
import { MeldRail } from '../../src/meld/rail.js';
import { MeldTransport, type MeldSend } from '../../src/meld/transport.js';
import { Secret } from '../../src/secret.js';
import { ALICE, fakeStore, fundingRecord } from '../fixtures.js';
// Installs the asset catalog; the e2e config has no setup file.
import '../setup.js';

/** Pinned: this suite never sends a key to another Meld environment. */
const SANDBOX = 'https://api-sb.meld.io';
const VERSION = '2026-11-01';
const PROVIDER = 'BANXA';
const { MELD_SANDBOX_KEY: key = '', MELD_SANDBOX_CUSTOMER_ID: customerId = '' } = process.env;

const reference = randomUUID();
const request: OrderRequest = {
  reference,
  customerId,
  provider: PROVIDER,
  paymentMethodType: 'SEPA',
  countryCode: 'DE',
  sourceAmount: '50',
  sourceCurrencyCode: 'EUR',
  destinationCurrencyCode: 'DOT',
  walletAddress: ALICE,
};

describe.skipIf(key === '' || customerId === '')('Meld sandbox: headless bank buy (test-only)', () => {
  const store = fakeStore();
  let send: MeldSend;
  let orders: MeldHeadlessOrders;
  let order: Extract<HeadlessOrder, { surface: 'bank' }>;
  let observe: () => Promise<FundingState | undefined>;

  beforeAll(() => {
    const apiKey = new Secret(key);
    send = new MeldTransport(SANDBOX, apiKey, 30_000).at(VERSION);
    orders = new MeldHeadlessOrders(send);
    const rail = new MeldRail(new MeldClient(SANDBOX, apiKey, VERSION, 30_000));
    const observations = { meld: withOrders(rail.observation(), new MeldOrderTransactions(send)) };
    observe = async () => {
      await tick(store, Date.now(), observations, 72 * 3_600_000, () => undefined, { workerId: 'sandbox', ttlMs: 60_000, batch: 5 });
      return (await store.byId(reference))?.status;
    };
  });

  it('quotes the corridor headless', async () => {
    const offers = await new MeldHeadlessQuotes(send, [PROVIDER]).quote({
      countryCode: request.countryCode,
      sourceCurrencyCode: request.sourceCurrencyCode,
      destinationCurrencyCode: request.destinationCurrencyCode,
      sourceAmount: request.sourceAmount,
      paymentMethodType: request.paymentMethodType,
    });
    expect(offers.map((offer) => offer.serviceProvider)).toContain(PROVIDER);
  });

  it('places a bank order with details, a transfer reference and a pay-by time', async () => {
    const placed = await orders.place(request);
    if (placed.surface !== 'bank') throw new Error(`expected a bank order, got ${placed.surface}`);
    order = placed;
    expect(order.instructions.reference).toMatch(/\S/);
    expect(order.expiresAt).toBeGreaterThan(Date.now());
  });

  it('answers a repeat under the same reference with the same order', async () => {
    expect(await orders.place(request)).toMatchObject({ orderId: order.orderId, instructions: order.instructions });
  });

  it('keeps the request open while the order is unpaid', async () => {
    // The row `POST /order` stores for this order.
    await store.create(
      fundingRecord({ id: reference, surface: 'bank', meld_order_id: order.orderId, payment_instructions: order.instructions, expires_at: order.expiresAt, created_at: Date.now() }),
    );
    expect(await observe()).toBe('session_opened');
  });

  it('concludes the request as settled after the simulated payment', async () => {
    expect(await send('POST', '/payments/mock/headless/simulate', { externalOrderId: reference })).toHaveProperty('transactionId');
    await expect.poll(observe, { timeout: 50_000, interval: 3_000 }).toBe('settled');
  });
});
