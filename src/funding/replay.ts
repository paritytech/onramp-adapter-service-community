/** What a request that already holds an idempotency key answers a second call with. */
import { reject, type Refusal } from '../contract.js';
import { TERMINAL_STATES } from './state.js';
import type { FundingRecord } from './types.js';

/**
 * Whether two rows commit to the same request.
 *
 * An idempotency key answers "is this the same request?", not only "have I seen this key?".
 * Replaying without comparing hands a caller who reuses a key with a different wallet or amount
 * the first request's settlement surface, for an intent they no longer express.
 *
 * Every committed term is compared, from the day it exists. `country` selects the provider set,
 * the fee schedule and the KYC path. A key reused across directions would hand a seller a buyer's
 * capture page.
 */
export const sameRequest = (already: FundingRecord, candidate: FundingRecord): boolean =>
  already.destination_currency_code === candidate.destination_currency_code &&
  already.wallet_address === candidate.wallet_address &&
  already.source_amount === candidate.source_amount &&
  already.direction === candidate.direction &&
  already.crypto_amount === candidate.crypto_amount &&
  already.fiat === candidate.fiat &&
  already.payment_method_type === candidate.payment_method_type &&
  already.country === candidate.country &&
  already.service_provider === candidate.service_provider &&
  already.rail === candidate.rail &&
  already.surface === candidate.surface;

/** The reservation is held by a call that has not finished. */
export const inFlight = (already: FundingRecord, key: string): Refusal =>
  reject(
    {
      tag: 'Other',
      value: {
        code: 'REQUEST_IN_FLIGHT',
        message: 'That request is still being opened. Retry shortly.',
        fundingRequestId: already.id,
      },
    },
    `idempotency key ${key} is held by an in-flight reservation`,
    409,
  );

export const keyReused = (already: FundingRecord, key: string): Refusal =>
  reject(
    {
      tag: 'Other',
      value: {
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: 'That idempotency key belongs to a different request. Use a new key.',
        fundingRequestId: already.id,
      },
    },
    `idempotency key ${key} was first used for funding request ${already.id} with different terms`,
    409,
  );

/** The payment surface of a live request can no longer be handed out. `why` completes the operator detail. */
export const surfaceExpired = (record: FundingRecord, why: string): Refusal =>
  reject(
    {
      tag: 'Other',
      value: {
        code: 'REQUEST_SURFACE_EXPIRED',
        message:
          'The payment page for that request has closed. We are still confirming whether it was paid. Check its status rather than starting another.',
        fundingRequestId: record.id,
      },
    },
    `idempotency key replays funding request ${record.id}, ${why}`,
    409,
  );

/**
 * Refuse a replay whose request is already over, before anything compares terms.
 *
 * Order matters: this must run before the `sameRequest` check. That check
 * compares `source_amount` and `service_provider`, which a consumer leaves out of its
 * idempotency key because both are solved from a live rate and drift between quotes. Checked
 * later, a concluded request whose price had moved would answer `IDEMPOTENCY_KEY_REUSED`
 * instead of its own conclusion.
 *
 * That cost two things. `REQUEST_ALREADY_SETTLED` (the code split out precisely so a client
 * cannot mistake "you have paid" for "start again") was unreachable on the ordinary path. And
 * an `expired` request never answered `REQUEST_CONCLUDED`, which is the only code the consumer
 * walks its attempt counter on, so a buyer whose payment window lapsed could not start another
 * on that burner. Ever.
 *
 * Terms are still compared for a live row, which is what that check was written for: being
 * handed a running settlement surface committed to an intent you are no longer expressing. A
 * request that is over has no surface to hand back, so there is nothing for the comparison to
 * protect.
 */
export function refuseIfOver(record: FundingRecord): void {
  if (TERMINAL_STATES.includes(record.status)) {
    // Three answers, because a caller can act on three different things.
    //
    // `expired` and `failed` mean the rail answered and nothing was paid, so starting a fresh
    // intent is safe and is what the caller should do.
    //
    // `settled` means the buyer has already paid, so it gets its own code rather than sharing
    // `REQUEST_CONCLUDED` with the two above. A client that starts a new intent on "concluded"
    // would otherwise open a second payable surface for a purchase that already succeeded.
    //
    // `unobserved` means the rail stopped being askable. Telling that caller to start a new one
    // would invite a second payment for an intent whose first payment cannot be ruled out,
    // which `state.ts` says this record must never claim, and it would claim it at the wire.
    //
    // The split is necessary but not sufficient on its own: whether a second payable surface
    // opens is decided in the client's default branch, which this repo cannot see. A client that
    // halts only on `REQUEST_OUTCOME_UNKNOWN` and retries everything else puts
    // `REQUEST_ALREADY_SETTLED` back into the retry branch. The rule that closes that gap is
    // part of the published contract: an unrecognised `Other` code must halt, never retry.
    const conclusion =
      record.status === 'unobserved'
        ? {
            code: 'REQUEST_OUTCOME_UNKNOWN',
            message: 'We could not confirm what happened to that request. Contact support before starting another.',
          }
        : record.status === 'settled'
          ? {
              code: 'REQUEST_ALREADY_SETTLED',
              message: 'That request has already been paid. Do not start another for it.',
            }
          : { code: 'REQUEST_CONCLUDED', message: 'That request has already concluded. Start a new one.' };
    throw reject(
      { tag: 'Other', value: { ...conclusion, fundingRequestId: record.id } },
      `idempotency key replays funding request ${record.id}, which concluded as ${record.status}`,
      409,
    );
  }
  // A withdrawn request has no surface to replay either, and it is not terminal, so it reaches
  // here rather than the branch above. Answering `201` would hand back the capture page the
  // cancel exists to take away.
  //
  // Its own code, because the instruction differs from every conclusion above: nothing was paid
  // and the buyer chose this, so starting again is safe and is what they want. The message stops
  // short of promising nothing will be paid. A transfer already on its way still settles
  // against this row, which is why cancelling leaves the worker watching.
  if (record.cancelled_at !== undefined) {
    throw reject(
      {
        tag: 'Other',
        value: {
          code: 'REQUEST_CANCELLED',
          message: 'That request was cancelled. Start a new one with a new key.',
          fundingRequestId: record.id,
        },
      },
      `idempotency key replays funding request ${record.id}, which the caller cancelled`,
      409,
    );
  }
}
