import { encodeAddress } from '@polkadot/util-crypto';
import { describe, expect, it, vi } from 'vitest';

import type { AuditEvent } from '../../src/audit.js';
import { parseConfig } from '../../src/config.js';
import { Refusal, reject, upstreamUnavailable } from '../../src/contract.js';
import type { OrderRequest } from '../../src/contract/headless.js';
import type { HeadlessOrder } from '../../src/meld/headless/order.js';
import { MeldHttpError } from '../../src/meld/transport.js';
import { OrderService, type OrderCaller } from '../../src/order/place.js';
import { ALICE, config, fakeStore, fundingRecord, headlessConfig } from '../fixtures.js';

const NOW = 1_800_000_000_000;
const CALLER: OrderCaller = {
  subject: { productId: 'app.dot', alias: 'dev:app.dot', proven: false },
  customerKeyHash: `0x${'ab'.repeat(32)}`,
  requestId: 'req-1',
  clientIpAddress: '203.0.113.24',
};
const REQUEST: OrderRequest = {
  idempotencyKey: 'idem-0000-0001',
  provider: 'BANXA',
  country: 'DE',
  fiat: 'EUR',
  sourceAmount: '50.00',
  destinationCurrencyCode: 'DOT',
  paymentMethodType: 'SEPA',
  walletAddress: ALICE,
};
const CHECKOUT = { id: 'order-1', paymentMethodResponseDetails: { sdkSessionToken: 'token' } };
const CARD: HeadlessOrder = { surface: 'card', orderId: 'order-1', checkout: CHECKOUT };
const BANK: HeadlessOrder = { surface: 'bank', orderId: 'order-1', instructions: { iban: 'GB22CLJU04130729901797', reference: '151431' }, expiresAt: NOW + 2_400_000 };

/** The refusal an attempt ends in: its `Other` code, or its tag. */
const outcomeOf = async (attempt: Promise<unknown>): Promise<string> => {
  const failure = await attempt.then(
    () => undefined,
    (error: unknown) => (error instanceof Refusal ? error.failure : undefined),
  );
  if (failure === undefined) throw new Error('expected a refusal');
  return failure.tag === 'Other' ? failure.value.code : failure.tag;
};

/** An order service over the in-memory store. The method is a bank transfer unless `category` says otherwise. */
function harness(opts: { category?: 'card' | 'bank' | 'wallet'; cfg?: ReturnType<typeof config> } = {}) {
  const store = fakeStore();
  const events: AuditEvent[] = [];
  let now = NOW;
  let ids = 0;
  const place = vi.fn(async (_order: { reference: string }): Promise<HeadlessOrder> => (opts.category === 'card' ? CARD : BANK));
  const checks = { checkBuy: vi.fn(async () => undefined), category: vi.fn(async (): Promise<'card' | 'bank' | 'wallet' | undefined> => opts.category ?? 'bank') };
  const customers = { known: vi.fn(async () => ({ externalId: 'ext-1', meldCustomerId: 'cust-1', hasEmail: true })) };
  const service = new OrderService({
    cfg: opts.cfg ?? parseConfig(headlessConfig()),
    checks,
    customers,
    funding: store,
    meld: { place },
    audit: { info: (event) => events.push(event) },
    clock: () => now,
    newId: () => `funding-${String((ids += 1))}`,
  });
  return {
    service,
    store,
    events,
    place,
    checks,
    customers,
    row: (id = 'funding-1') => store.rows.get(id),
    order: (over: Partial<OrderRequest> = {}) => service.place(CALLER, { ...REQUEST, ...over }),
    later: (ms: number) => {
      now += ms;
    },
  };
}

describe('OrderService.place: a new request', () => {
  it('stores a bank order, then answers with what to pay and by when', async () => {
    const h = harness();
    expect(await h.order()).toEqual({ fundingRequestId: 'funding-1', surface: 'bank', instructions: BANK.instructions, expiresAt: NOW + 2_400_000 });

    expect(h.row()).toMatchObject({ status: 'session_opened', surface: 'bank', meld_order_id: 'order-1', payment_instructions: BANK.instructions, expires_at: NOW + 2_400_000 });
    expect(h.place).toHaveBeenCalledWith({
      reference: 'funding-1',
      customerId: 'cust-1',
      provider: 'BANXA',
      paymentMethodType: 'SEPA',
      countryCode: 'DE',
      sourceAmount: '50.00',
      sourceCurrencyCode: 'EUR',
      destinationCurrencyCode: 'DOT',
      walletAddress: ALICE,
      clientIpAddress: '203.0.113.24',
    });
    expect(h.events.map((event) => event.event)).toEqual(['order.created']);
  });

  it("stores a card order's id but never its checkout", async () => {
    const h = harness({ category: 'card' });
    expect(await h.order({ paymentMethodType: 'CREDIT_DEBIT_CARD' })).toEqual({ fundingRequestId: 'funding-1', surface: 'card', checkout: CHECKOUT });
    expect(h.row()).toMatchObject({ status: 'session_opened', surface: 'card', meld_order_id: 'order-1' });
    expect(JSON.stringify(h.row())).not.toContain('sdkSessionToken');
  });

  it.each([
    ['the buyer is not ready', new MeldHttpError(403, 'KYC_NOT_COMPLETED'), 'CUSTOMER_NOT_READY'],
    ['the provider said no', new MeldHttpError(400, 'INVALID_AMOUNT'), 'AMOUNT_REJECTED'],
    ['an order exists that Meld does not return', new MeldHttpError(409, 'IDEMPOTENCY_KEY_CONFLICT'), 'PROVIDER_REJECTED'],
    ['Meld answers with the other surface', undefined, 'PROVIDER_REJECTED'],
  ])('ends the request and frees its key when %s', async (_case, failure, expected) => {
    const h = harness();
    if (failure === undefined) h.place.mockResolvedValueOnce(CARD);
    else h.place.mockRejectedValueOnce(failure);

    expect(await outcomeOf(h.order())).toBe(expected);
    expect(h.row()).toMatchObject({ status: 'refused', client_reference: undefined, meld_order_id: undefined });
    expect(h.events.map((event) => event.event)).toEqual(['order.refused']);

    await h.order();
    expect(h.place).toHaveBeenLastCalledWith(expect.objectContaining({ reference: 'funding-2' }));
  });

  it.each([
    ['Meld does not answer', upstreamUnavailable('timeout')],
    ['the first call still runs', new MeldHttpError(425)],
    ['Meld fails', new MeldHttpError(503)],
  ])('keeps the request open when %s, and a repeat finishes it under the same reference', async (_case, failure) => {
    const h = harness();
    h.place.mockRejectedValueOnce(failure);

    expect(await outcomeOf(h.order())).toBe('ProviderTimeout');
    expect(h.row()).toMatchObject({ status: 'created', client_reference: REQUEST.idempotencyKey });

    expect(await h.order()).toMatchObject({ fundingRequestId: 'funding-1', surface: 'bank' });
    expect(h.place.mock.calls.map(([order]) => order.reference)).toEqual(['funding-1', 'funding-1']);
    expect(h.row()?.status).toBe('session_opened');
  });

  it('answers "in flight" when a parallel call stored the order first', async () => {
    const h = harness();
    h.place.mockImplementationOnce(async () => {
      await h.store.update('funding-1', 'session_opened', NOW, { meldOrderId: 'order-1' });
      return BANK;
    });
    expect(await outcomeOf(h.order())).toBe('REQUEST_IN_FLIGHT');
  });

  it('reports an order it could not store, and does not answer with it', async () => {
    const h = harness();
    h.place.mockImplementationOnce(async () => {
      h.store.rows.delete('funding-1');
      h.store.update = async () => Promise.reject(new Error('connection lost'));
      return BANK;
    });
    await expect(h.order()).rejects.toThrow('connection lost');
    expect(h.events.map((event) => event.event)).toEqual(['order.orphaned']);
  });

  it.each([
    ['orders are switched off', { cfg: parseConfig(headlessConfig({ session_creation_enabled: false })) }, {}, 'RouteWithdrawn'],
    ['the provider is not a headless provider here', {}, { provider: 'TRANSAK' }, 'PROVIDER_UNAVAILABLE'],
    ['the method has no headless surface', { category: 'wallet' as const }, {}, 'PAYMENT_METHOD_UNSUPPORTED'],
    ['the address is not an account', {}, { walletAddress: 'not-an-address' }, 'INVALID_ADDRESS'],
  ])('refuses before any row or Meld call when %s', async (_case, opts, over, expected) => {
    const h = harness(opts);
    expect(await outcomeOf(h.order(over))).toBe(expected);
    expect(h.store.rows.size).toBe(0);
    expect(h.place).not.toHaveBeenCalled();
  });

  it.each([
    ['the amount is outside the bound', (h: ReturnType<typeof harness>) => h.checks.checkBuy.mockRejectedValueOnce(reject({ tag: 'BelowMinimum' }, 'low')), 'BelowMinimum'],
    ['the catalog cannot be read', (h: ReturnType<typeof harness>) => h.checks.category.mockResolvedValueOnce(undefined), 'ProviderTimeout'],
    ['the key has no Meld customer', (h: ReturnType<typeof harness>) => h.customers.known.mockRejectedValueOnce(reject({ tag: 'Other', value: { code: 'CUSTOMER_REQUIRED', message: 'm' } }, 'none')), 'CUSTOMER_REQUIRED'],
  ])('refuses before any row or Meld call when %s', async (_case, arrange, expected) => {
    const h = harness();
    arrange(h);
    expect(await outcomeOf(h.order())).toBe(expected);
    expect(h.store.rows.size).toBe(0);
    expect(h.place).not.toHaveBeenCalled();
  });
});

describe('OrderService.place: a repeat under the same key', () => {
  it('answers a bank request from the stored details, until its time limit', async () => {
    const h = harness();
    const first = await h.order();
    expect(await h.order()).toEqual(first);
    expect(h.place).toHaveBeenCalledTimes(1);

    h.later(2_400_000);
    expect(await outcomeOf(h.order())).toBe('REQUEST_SURFACE_EXPIRED');
    expect(h.place).toHaveBeenCalledTimes(1);
  });

  it('asks Meld again for a card order, under the same reference, and leaves the row as it is', async () => {
    const h = harness({ category: 'card' });
    const first = await h.order({ paymentMethodType: 'CREDIT_DEBIT_CARD' });
    const stored = structuredClone(h.row());

    expect(await h.order({ paymentMethodType: 'CREDIT_DEBIT_CARD' })).toEqual(first);
    expect(h.place.mock.calls.map(([order]) => order.reference)).toEqual(['funding-1', 'funding-1']);
    expect(h.row()).toEqual(stored);
    expect(h.events.map((event) => event.event)).toEqual(['order.created']);
  });

  it.each([
    ['refuses it', () => Promise.reject(new MeldHttpError(409, 'IDEMPOTENCY_KEY_CONFLICT'))],
    ['answers with another order', () => Promise.resolve({ ...CARD, orderId: 'order-2' })],
  ])('keeps a card request live and only tracked when Meld %s', async (_case, answer) => {
    const h = harness({ category: 'card' });
    await h.order({ paymentMethodType: 'CREDIT_DEBIT_CARD' });
    h.place.mockImplementationOnce(answer);

    expect(await outcomeOf(h.order({ paymentMethodType: 'CREDIT_DEBIT_CARD' }))).toBe('REQUEST_SURFACE_EXPIRED');
    expect(h.row()).toMatchObject({ status: 'session_opened', client_reference: REQUEST.idempotencyKey });
  });

  it.each([
    ['other terms', { sourceAmount: '60.00' }],
    ['another burner', { walletAddress: encodeAddress(new Uint8Array(32).fill(9), 0) }],
  ])('refuses %s without a Meld call', async (_case, over) => {
    const h = harness();
    await h.order();
    expect(await outcomeOf(h.order(over))).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(h.place).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a payment is seen', { status: 'transaction_seen' as const }, 'REQUEST_SURFACE_EXPIRED'],
    ['it is paid', { status: 'settled' as const }, 'REQUEST_ALREADY_SETTLED'],
    ['the key belongs to a widget request', { status: 'session_opened' as const, surface: 'widget' as const }, 'IDEMPOTENCY_KEY_REUSED'],
  ])('sends nothing to Meld when %s', async (_case, state, expected) => {
    const h = harness();
    await h.order();
    h.store.rows.set('funding-1', { ...(h.row() ?? fundingRecord()), ...state });

    expect(await outcomeOf(h.order())).toBe(expected);
    expect(h.place).toHaveBeenCalledTimes(1);
  });
});
