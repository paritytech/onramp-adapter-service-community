import { describe, expect, it, vi } from 'vitest';

import { observeOrder, withOrders, type OrderLookup } from '../../src/funding/observe-headless.js';
import type { FundingRecord } from '../../src/funding/types.js';
import { tick, type RailObservation } from '../../src/funding/worker.js';
import { fakeStore, fundingRecord } from '../fixtures.js';

const NOW = 1_700_000_000_000;
const WINDOW = 72 * 3_600_000;

const order = (surface: 'card' | 'bank', over: Partial<FundingRecord> = {}): FundingRecord =>
  fundingRecord({ surface, meld_order_id: 'order-1', provider_session_id: undefined, created_at: NOW, ...over });
const answering = (status?: string | null) => ({
  find: vi.fn<OrderLookup['find']>(async () => (status === undefined ? undefined : { id: 'tx-1', status })),
});

describe('observeOrder', () => {
  it('looks the order up by its Meld id and the funding id', async () => {
    const orders = answering();
    expect(await observeOrder(order('card'), orders)).toBeUndefined();
    expect(orders.find).toHaveBeenCalledWith('order-1', 'funding-1');
  });

  it.each([
    ['a card order that has a transaction', order('card'), 'PENDING', { id: 'tx-1', status: 'PENDING' }],
    ['a bank order nobody paid yet', order('bank'), 'pending', undefined],
    ['a bank order Meld cancelled unpaid', order('bank'), 'CANCELLED', { id: 'tx-1', status: 'CANCELLED', unpaid: true }],
    ['a bank order whose transfer arrived', order('bank'), 'SETTLING', { id: 'tx-1', status: 'SETTLING' }],
    ['a bank order with no status', order('bank'), null, { id: 'tx-1', status: null }],
    ['a bank payment cancelled after it was seen', order('bank', { status: 'transaction_seen' }), 'CANCELLED', { id: 'tx-1', status: 'CANCELLED' }],
    ['a card order cancelled', order('card'), 'CANCELLED', { id: 'tx-1', status: 'CANCELLED' }],
  ])('reads %s', async (_case, record, status, seen) => {
    expect(await observeOrder(record, answering(status))).toEqual(seen);
  });

  it('refuses a row that has no order to ask about', async () => {
    const orders = answering('PENDING');
    await expect(observeOrder(order('bank', { meld_order_id: undefined }), orders)).rejects.toThrow(/no Meld order id/);
    expect(orders.find).not.toHaveBeenCalled();
  });
});

describe('the worker over headless orders', () => {
  const widget: RailObservation = {
    finder: vi.fn(async () => ({ id: 'tx-widget', status: 'PENDING' })),
    mapper: (status) => (status === 'SETTLED' ? 'settled' : status === 'CANCELLED' ? 'failed' : 'transaction_seen'),
  };
  const run = async (record: FundingRecord, status: string | undefined, now = NOW) => {
    const store = fakeStore([record]);
    const observation = withOrders(widget, answering(status));
    await tick(store, now, { meld: observation }, WINDOW, () => undefined, { workerId: 'worker', ttlMs: 60_000, batch: 50 });
    const { status: state, provider_status, provider_transaction_id } = (await store.byId(record.id)) ?? {};
    return { state, provider_status, provider_transaction_id };
  };

  it.each([
    ['keeps a bank order open while its transfer is awaited', order('bank'), 'PENDING', NOW, { state: 'session_opened' }],
    ['ends an unpaid bank order when Meld cancels it', order('bank'), 'CANCELLED', NOW, { state: 'expired', provider_status: 'CANCELLED', provider_transaction_id: 'tx-1' }],
    ['ends an unpaid bank order at the end of the window', order('bank', { expires_at: NOW + 2_400_000 }), 'PENDING', NOW + WINDOW + 1, { state: 'expired' }],
    ['sees a bank transfer', order('bank'), 'SETTLING', NOW, { state: 'transaction_seen', provider_status: 'SETTLING' }],
    ['sees a card payment', order('card'), 'PENDING', NOW, { state: 'transaction_seen', provider_status: 'PENDING' }],
    ['concludes a seen payment by the rail mapping', order('card', { status: 'transaction_seen' }), 'SETTLED', NOW, { state: 'settled' }],
    ['leaves a widget request to the rail finder', fundingRecord({ created_at: NOW }), undefined, NOW, { state: 'transaction_seen', provider_transaction_id: 'tx-widget' }],
  ])('%s', async (_case, record, status, now, expected) => {
    expect(await run(record, status, now)).toMatchObject(expected);
  });
});
