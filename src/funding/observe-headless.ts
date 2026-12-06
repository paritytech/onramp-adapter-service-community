/** How the worker observes a headless order: by its Meld order id, with the rules a bank order needs. */
import type { FundingRecord } from './types.js';
import type { RailObservation, TransactionObservation } from './worker.js';

export interface OrderLookup {
  find(orderId: string, reference: string): Promise<{ id: string; status?: string | null | undefined } | undefined>;
}

/**
 * A bank order has a `PENDING` transaction from the start, before any transfer, so that status is
 * not a payment. Meld cancels a bank order nobody paid: the buyer did not pay, nothing failed.
 */
export async function observeOrder(record: FundingRecord, orders: OrderLookup): Promise<TransactionObservation | undefined> {
  if (record.meld_order_id === undefined) throw new Error(`Headless funding request ${record.id} has no Meld order id.`);
  const txn = await orders.find(record.meld_order_id, record.id);
  if (txn === undefined) return undefined;

  const status = txn.status?.toUpperCase();
  const awaitsTransfer = record.surface === 'bank' && record.status === 'session_opened';
  if (awaitsTransfer && status === 'PENDING') return undefined;
  return { id: txn.id, status: txn.status ?? null, ...(awaitsTransfer && status === 'CANCELLED' ? { unpaid: true } : {}) };
}

/** A rail's observation, with its headless orders found by order instead of by session. */
export const withOrders = (widget: RailObservation, orders: OrderLookup): RailObservation => ({
  mapper: widget.mapper,
  finder: (record) => (record.surface === 'widget' ? widget.finder(record) : observeOrder(record, orders)),
});
