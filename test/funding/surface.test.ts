import { describe, expect, it } from 'vitest';

import { toFundingRequestDto, type FundingRecord } from '../../src/funding/types.js';
import { fundingRecord } from '../fixtures.js';

const NOW = 1_700_000_000_000;
const PAY_BY = NOW + 2_400_000;
const DETAILS = { iban: 'GB22CLJU04130729901797', reference: '90071992547409931' };

const bank = (over: Partial<FundingRecord> = {}): FundingRecord =>
  fundingRecord({ surface: 'bank', meld_order_id: 'order-1', payment_instructions: DETAILS, expires_at: PAY_BY, ...over });
const paymentOf = (record: FundingRecord, now = NOW) => {
  const { surface, paymentInstructions, paymentReference } = toFundingRequestDto(record, now);
  return { surface, paymentInstructions, paymentReference };
};
const referenceOnly = { surface: 'bank', paymentInstructions: undefined, paymentReference: DETAILS.reference };

describe('how a funding request is paid, on the wire', () => {
  it('shows the bank details while the transfer is awaited', () => {
    expect(paymentOf(bank())).toEqual({ surface: 'bank', paymentInstructions: DETAILS, paymentReference: DETAILS.reference });
    expect(toFundingRequestDto(bank(), NOW).expiresAt).toBe(PAY_BY);
  });

  it.each([
    ['the pay-by time has passed', bank(), PAY_BY],
    ['a transfer was seen', bank({ status: 'transaction_seen' }), NOW],
    ['the order ended unpaid', bank({ status: 'expired' }), NOW],
    ['the caller cancelled', bank({ cancelled_at: NOW - 1 }), NOW],
  ])('keeps only the transfer reference once %s', (_case, record, now) => {
    expect(paymentOf(record, now)).toEqual(referenceOnly);
  });

  it.each([
    ['a card order', fundingRecord({ surface: 'card', meld_order_id: 'order-1' }), { surface: 'card' }],
    ['a widget session', fundingRecord(), { surface: 'widget' }],
    ['bank details that carry no reference', bank({ payment_instructions: { iban: DETAILS.iban } }), { surface: 'bank', paymentInstructions: { iban: DETAILS.iban } }],
  ])('names no reference for %s', (_case, record, expected) => {
    expect(paymentOf(record)).toEqual({ paymentInstructions: undefined, paymentReference: undefined, ...expected });
  });

  it('never carries the Meld order id', () => {
    expect(JSON.stringify(toFundingRequestDto(bank(), NOW))).not.toContain('order-1');
  });
});
