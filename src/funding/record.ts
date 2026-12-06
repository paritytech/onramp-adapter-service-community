import type { Subject } from '../auth.js';
import type { FundingFailure } from '../contract.js';
import type { Direction, RailName } from '../rail.js';
import type { Surface } from './surface.js';
import type { FundingRecord } from './types.js';

/**
 * Build a funding row.
 *
 * One constructor rather than two literals, because the two were the same twenty-three fields in
 * the same order differing in six values, and `schema.ts` has already grown the struct three times.
 * `test/fixtures.ts` carries this exact lesson ("the same twenty-three fields were written out in
 * full in four places... the fifth got missed"), and it was applied to the tests and not to the
 * path that spends money.
 *
 * Every field a row can hold that is not yet known is `undefined` here: a row is only ever
 * created before the rail has answered, so no caller has a session id, a URL or an expiry to
 * pass. Those arrive through `update`.
 */
export function newFundingRecord(terms: {
  id: string;
  subject: Subject;
  /** Which way this request moves value; decides which of the two amounts below is set. */
  direction: Direction;
  destinationCurrencyCode: string;
  /** Absent on a sell: no caller supplies the address, the provider issues it. */
  walletAddress: string | undefined;
  /** The committed fiat, on a buy. */
  sourceAmount: string | undefined;
  /** The committed crypto, on a sell, at full precision. */
  cryptoAmount: string | undefined;
  fiat: string;
  paymentMethodType: string;
  /** Committed like the rest: it selects the provider set and the KYC path at the rail. */
  country?: string | undefined;
  serviceProvider: string | undefined;
  clientReference: string | undefined;
  rail: RailName;
  /** Absent for the provider's widget. */
  surface?: Surface;
  status: Extract<FundingRecord['status'], 'created' | 'refused'>;
  /** Set on a refusal, absent on `created`: there is nothing yet to explain. */
  reason?: FundingFailure['tag'];
  now: number;
}): FundingRecord {
  return {
    id: terms.id,
    subject_alias: terms.subject.alias,
    product_id: terms.subject.productId,
    direction: terms.direction,
    destination_currency_code: terms.destinationCurrencyCode,
    wallet_address: terms.walletAddress,
    source_amount: terms.sourceAmount,
    crypto_amount: terms.cryptoAmount,
    fiat: terms.fiat,
    payment_method_type: terms.paymentMethodType,
    country: terms.country,
    service_provider: terms.serviceProvider,
    client_reference: terms.clientReference,
    rail: terms.rail,
    provider_session_id: undefined,
    provider_transaction_id: undefined,
    provider_status: undefined,
    widget_url: undefined,
    hosted_widget_url: undefined,
    expires_at: undefined,
    // The deposit leg is observed, never requested: the worker fills it from the provider's
    // transaction (see `meld/rail.ts`). Written out rather than omitted, so a row's shape is
    // stated in full at the one place rows are built.
    deposit_address: undefined,
    deposit_amount: undefined,
    deposit_currency: undefined,
    deposit_memo: undefined,
    deposit_observed_at: undefined,
    surface: terms.surface ?? 'widget',
    status: terms.status,
    reason: terms.reason,
    status_history: [{ status: terms.status, at: terms.now }],
    created_at: terms.now,
    updated_at: terms.now,
  };
}
