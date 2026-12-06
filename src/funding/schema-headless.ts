import { SURFACES } from './surface.js';

/**
 * The v9 -> v10 additions to `funding_requests`, in append order: `freshSchema()` and the migration
 * must build the same table.
 */
export const ORDER_COLUMNS = [
  " surface TEXT NOT NULL DEFAULT 'widget'",
  ' meld_order_id TEXT',
  ' payment_instructions JSONB',
];

export const SURFACE_CONSTRAINT = `CONSTRAINT funding_surface_known CHECK (surface IN (${SURFACES.map((s) => `'${s}'`).join(', ')}))`;

/**
 * One Meld customer per customer key. Only a hash of the key is kept, and no column links a row to
 * a caller alias or a funding request.
 */
export const MELD_CUSTOMERS_TABLE =
  'CREATE TABLE meld_customers (' +
  ' customer_key_hash TEXT PRIMARY KEY,' +
  ' external_id TEXT NOT NULL UNIQUE,' +
  ' meld_customer_id TEXT UNIQUE,' +
  ' created_at BIGINT NOT NULL,' +
  " CONSTRAINT meld_customers_hash_shape CHECK (customer_key_hash ~ '^0x[0-9a-f]{64}$')" +
  ')';

/** v10 -> v11: whether the Meld customer has an email. The address itself is never kept. */
export const CUSTOMER_EMAIL_FLAG = 'ALTER TABLE meld_customers ADD COLUMN has_email BOOLEAN NOT NULL DEFAULT FALSE';
