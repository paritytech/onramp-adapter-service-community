import { describe, expect, it } from 'vitest';

import type { SupportedCorridorRow } from '../../src/funding/store.js';
import type { Corridor } from '../../src/meld/discovery.js';
import { narrowCorridor, narrowRow, servesHeadless } from '../../src/supported/roster.js';

const headless = servesHeadless(['BANXA', 'MERCURYO']);

const card = { paymentMethodType: 'CREDIT_DEBIT_CARD', category: 'card' as const, currency: 'EUR', min: '5', max: '15000' };
const sepa = { paymentMethodType: 'SEPA', category: 'bank' as const, currency: 'EUR', min: '10', max: '30000' };
const ideal = { paymentMethodType: 'IDEAL', category: 'bank' as const, currency: 'EUR', min: '15', max: '500' };

const rosters = {
  card: [
    { provider: 'TRANSAK', min: '5', max: '15000' },
    { provider: 'BANXA', min: '10', max: '5000', headless: true as const },
    { provider: 'MERCURYO', min: '30', max: '2000', headless: true as const },
  ],
  // UNLIMIT serves headless but is not a configured provider.
  sepa: [
    { provider: 'BANXA', min: '25', max: '95', headless: true as const },
    { provider: 'UNLIMIT', min: '10', max: '30000', headless: true as const },
  ],
  // BANXA is configured but serves this method through its widget only.
  ideal: [{ provider: 'BANXA', min: '15', max: '500' }],
};

const row: SupportedCorridorRow = {
  destination_currency_code: 'DOT',
  direction: 'buy',
  country: 'DE',
  name: 'Germany',
  fiat: 'EUR',
  methods: [card, sepa, ideal],
  method_providers: [
    { paymentMethodType: 'CREDIT_DEBIT_CARD', providers: rosters.card },
    { paymentMethodType: 'SEPA', providers: rosters.sepa },
    { paymentMethodType: 'IDEAL', providers: rosters.ideal },
  ],
  updated_at: 0,
};

describe('narrowRow with servesHeadless', () => {
  it('keeps the methods a configured provider serves headless, bounded by those providers', () => {
    const narrowed = narrowRow(row, headless);
    expect(narrowed.methods).toEqual([
      { ...card, min: '10', max: '5000' },
      { ...sepa, min: '25', max: '95' },
    ]);
    expect(narrowed.method_providers).toEqual([
      { paymentMethodType: 'CREDIT_DEBIT_CARD', providers: rosters.card.slice(1) },
      { paymentMethodType: 'SEPA', providers: rosters.sepa.slice(0, 1) },
    ]);
  });

  it('keeps no method of a row stored without a roster', () => {
    const bare: SupportedCorridorRow = { ...row };
    delete bare.method_providers;
    expect(narrowRow(bare, headless).methods).toEqual([]);
  });
});

describe('narrowCorridor with servesHeadless', () => {
  it('narrows a live corridor the same way', () => {
    const corridor: Corridor = {
      country: 'DE',
      fiat: 'EUR',
      crypto: 'DOT',
      methods: [
        { ...card, providers: rosters.card },
        { ...ideal, providers: rosters.ideal },
      ],
    };
    expect(narrowCorridor(corridor, headless).methods).toEqual([{ ...card, min: '10', max: '5000', providers: rosters.card.slice(1) }]);
  });
});
