import type { Pool } from 'pg';

export interface CustomerRow {
  keyHash: string;
  /** The random id Meld knows the customer by on our side. */
  externalId: string;
  /** Absent until Meld has created the customer. */
  meldCustomerId: string | undefined;
  createdAt: number;
}

interface Row {
  customer_key_hash: string;
  external_id: string;
  meld_customer_id: string | null;
  created_at: number;
}

const RETURNING = 'RETURNING customer_key_hash, external_id, meld_customer_id, created_at';

/** The no-op update makes a conflicting insert return the row that already holds the key. */
const ENSURE_QUERY =
  'INSERT INTO meld_customers (customer_key_hash, external_id, created_at) VALUES ($1, $2, $3) ' +
  `ON CONFLICT (customer_key_hash) DO UPDATE SET customer_key_hash = EXCLUDED.customer_key_hash ${RETURNING}`;

const ATTACH_QUERY =
  'UPDATE meld_customers SET meld_customer_id = COALESCE(meld_customer_id, $2) ' +
  `WHERE customer_key_hash = $1 ${RETURNING}`;

const FIND_QUERY = 'SELECT customer_key_hash, external_id, meld_customer_id, created_at FROM meld_customers WHERE customer_key_hash = $1';

const toCustomer = (row: Row): CustomerRow => ({
  keyHash: row.customer_key_hash,
  externalId: row.external_id,
  meldCustomerId: row.meld_customer_id ?? undefined,
  createdAt: row.created_at,
});

export class CustomerStore {
  constructor(private readonly db: Pick<Pool, 'query'>) {}

  /** The row for this key, created with `externalId` only when the key has none yet. */
  async ensure(keyHash: string, externalId: string, now: number): Promise<CustomerRow> {
    const result = await this.db.query<Row>(ENSURE_QUERY, [keyHash, externalId, now]);
    return toCustomer(result.rows[0] as Row);
  }

  async find(keyHash: string): Promise<CustomerRow | undefined> {
    const row = (await this.db.query<Row>(FIND_QUERY, [keyHash])).rows[0];
    return row === undefined ? undefined : toCustomer(row);
  }

  /** Records the Meld customer once; a later id never replaces the first. */
  async attach(keyHash: string, meldCustomerId: string): Promise<CustomerRow | undefined> {
    const result = await this.db.query<Row>(ATTACH_QUERY, [keyHash, meldCustomerId]);
    const row = result.rows[0];
    return row === undefined ? undefined : toCustomer(row);
  }
}
