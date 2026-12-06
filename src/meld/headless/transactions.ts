import { transactionSearchResponse, type MeldTransaction } from '../client.js';
import { readMeld, type MeldSend } from '../transport.js';

const byOrder = (orderId: string) => `/payments/transactions?orderIds=${encodeURIComponent(orderId)}`;

export class MeldOrderTransactions {
  constructor(private readonly send: MeldSend) {}

  /**
   * The transaction of one headless order, or nothing while Meld has none.
   *
   * Every row must name this order, and none may name another reference: an ignored filter
   * returns other buyers' payments. A row that fails, or a second row, throws.
   */
  async find(orderId: string, reference: string): Promise<MeldTransaction | undefined> {
    const parsed = readMeld(transactionSearchResponse, await this.send('GET', byOrder(orderId)), 'order transaction search');
    const rows = Array.isArray(parsed) ? parsed : parsed.transactions;
    const mine = rows.filter((row) => row.orderId === orderId && (row.externalReferenceId ?? reference) === reference);
    if (mine.length !== rows.length || mine.length > 1) {
      throw new Error(`Meld returned ${String(rows.length)} transaction(s) for order ${orderId}, ${String(mine.length)} of them its own.`);
    }
    return mine[0];
  }
}
