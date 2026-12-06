import { afterEach, describe, expect, it, vi } from 'vitest';

import { MeldOrderTransactions } from '../../../src/meld/headless/transactions.js';
import { VERSION, send, stubMeld } from './stub.js';

const MINE = { id: 'tx-1', status: 'PENDING', orderId: 'order-1', externalReferenceId: 'funding-1', externalSessionId: null };
const find = () => new MeldOrderTransactions(send()).find('order-1', 'funding-1');

afterEach(() => vi.unstubAllGlobals());

describe('MeldOrderTransactions.find', () => {
  it('asks for the transactions of the order', async () => {
    const sent = stubMeld(200, { transactions: [MINE], count: 1 });

    expect(await find()).toMatchObject({ id: 'tx-1', status: 'PENDING' });
    expect(sent()).toMatchObject({ method: 'GET', version: VERSION });
    expect(`${sent().url.pathname}${sent().url.search}`).toBe('/payments/transactions?orderIds=order-1');
  });

  it.each([
    ['Meld has no transaction yet', []],
    ['the row carries no reference', [{ ...MINE, externalReferenceId: null }]],
  ])('answers when %s', async (_case, transactions) => {
    stubMeld(200, { transactions });
    expect((await find())?.id).toBe(transactions.length === 0 ? undefined : 'tx-1');
  });

  it.each([
    ['a row of another order', [{ ...MINE, orderId: 'order-2' }]],
    ['a row with no order', [{ ...MINE, orderId: null }]],
    ['a row under another reference', [{ ...MINE, externalReferenceId: 'funding-2' }]],
    ['its own row beside another', [MINE, { ...MINE, id: 'tx-2', orderId: 'order-2' }]],
    ['two rows of the order', [MINE, { ...MINE, id: 'tx-2' }]],
  ])('throws on %s', async (_case, transactions) => {
    stubMeld(200, { transactions });
    await expect(find()).rejects.toThrow(/transaction\(s\) for order order-1/);
  });
});
