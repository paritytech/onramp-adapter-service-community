import type { Pool } from 'pg';

export interface CustomerRow {
  keyHash: string;
  /** The random id Meld knows the customer by on our side. */
  externalId: string;
  /** Absent until Meld has created the customer. */
  meldCustomerId: string | undefined;
  /** True once an email is on the Meld customer. */
  hasEmail: boolean;
  createdAt: number;
}

interface Row {
  customer_key_hash: string;
  external_id: string;
  meld_customer_id: string | null;
  has_email: boolean;
  created_at: number;
}

const COLUMNS = 'customer_key_hash, external_id, meld_customer_id, has_email, created_at';
const RETURNING = `RETURNING ${COLUMNS}`;

/** The no-op update makes a conflicting insert return the row that already holds the key. */
const ENSURE_QUERY =
  'INSERT INTO meld_customers (customer_key_hash, external_id, created_at) VALUES ($1, $2, $3) ' +
  `ON CONFLICT (customer_key_hash) DO UPDATE SET customer_key_hash = EXCLUDED.customer_key_hash ${RETURNING}`;

const ATTACH_QUERY =
  'UPDATE meld_customers SET meld_customer_id = COALESCE(meld_customer_id, $2) ' +
  `WHERE customer_key_hash = $1 ${RETURNING}`;

const EMAIL_QUERY = 'UPDATE meld_customers SET has_email = TRUE WHERE customer_key_hash = $1';

const FIND_QUERY = `SELECT ${COLUMNS} FROM meld_customers WHERE customer_key_hash = $1`;

const toCustomer = (row: Row): CustomerRow => ({
  keyHash: row.customer_key_hash,
  externalId: row.external_id,
  meldCustomerId: row.meld_customer_id ?? undefined,
  hasEmail: row.has_email,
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

  /** Records that Meld accepted an email for this customer. */
  async markEmail(keyHash: string): Promise<void> {
    await this.db.query(EMAIL_QUERY, [keyHash]);
  }
}
