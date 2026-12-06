import { afterEach, describe, expect, it, vi } from 'vitest';

import { Refusal } from '../../../src/contract.js';
import { MeldChecklist } from '../../../src/meld/headless/checklist.js';
import { send, stubMeld } from './stub.js';

const ORDER = {
  paymentMethodType: 'SEPA',
  sourceCurrencyCode: 'EUR',
  sourceAmount: '50.00',
  destinationCurrencyCode: 'USDC_DOT',
  countryCode: 'DE',
};

/** The shape the sandbox answered for Banxa right after Unified KYC was approved. */
const AFTER_KYC = {
  serviceProvider: 'BANXA',
  eligible: false,
  requirements: [
    { type: 'ORDER_ROUTE', code: 'ORDER_ROUTE', status: 'SATISFIED', timing: 'PRE_ORDER' },
    {
      type: 'AGREEMENT',
      code: 'TERMS_OF_SERVICE',
      status: 'REQUIRED',
      timing: 'PRE_ORDER',
      url: 'https://provider.example/terms.pdf',
      action: { type: 'CALL', method: 'POST', path: '/accounts/terms-of-service/acceptances', body: {} },
    },
    { type: 'MELD_KYC', code: 'MELD_KYC_APPROVED', status: 'SATISFIED', timing: 'PRE_ORDER', level: 'LEVEL_2' },
    {
      type: 'PROVIDER_EXTRA_FIELDS',
      code: 'PROVIDER_EXTRA_KYC',
      status: 'REQUIRED',
      timing: 'PRE_ORDER',
      missingFields: [
        { key: 'fullName', label: 'Full name', source: 'SUMSUB', fieldType: 'STRING' },
        { providerCode: 'occupation', source: 'INTEGRATOR' },
      ],
    },
    {
      type: 'PROVIDER_REVIEW',
      code: 'PROVIDER_KYC_APPROVED',
      status: 'PENDING',
      timing: 'PRE_ORDER',
      dependsOn: ['PROVIDER_EXTRA_KYC'],
      action: { type: 'WAIT', event: 'CUSTOMER_KYC_STATUS_CHANGE' },
    },
  ],
};

const read = () => new MeldChecklist(send()).read('cust-1', 'BANXA', ORDER);

afterEach(() => vi.unstubAllGlobals());

describe('MeldChecklist', () => {
  it('asks for the provider, the customer and the whole order', async () => {
    const sent = stubMeld(200, AFTER_KYC);
    await read();
    expect(sent().url.pathname).toBe('/crypto/onramp/BANXA/requirements');
    expect(Object.fromEntries(sent().url.searchParams)).toEqual({ customerId: 'cust-1', ...ORDER });
  });

  it('reads each step with what clears it', async () => {
    stubMeld(200, AFTER_KYC);
    const { eligible, steps } = await read();
    expect(eligible).toBe(false);
    expect(steps.map((s) => [s.type, s.status, s.action])).toEqual([
      ['ORDER_ROUTE', 'satisfied', undefined],
      ['AGREEMENT', 'required', 'CALL'],
      ['MELD_KYC', 'satisfied', undefined],
      ['PROVIDER_EXTRA_FIELDS', 'required', undefined],
      ['PROVIDER_REVIEW', 'pending', 'WAIT'],
    ]);
    expect(steps[1]?.url).toBe('https://provider.example/terms.pdf');
    expect(steps[3]?.missingFields).toEqual([
      { key: 'fullName', label: 'Full name', source: 'SUMSUB' },
      { key: undefined, label: undefined, source: 'INTEGRATOR' },
    ]);
    expect(steps[4]?.dependsOn).toEqual(['PROVIDER_EXTRA_KYC']);
  });

  it('keeps a step it does not know and never reads a new status as satisfied', async () => {
    stubMeld(200, {
      requirements: [
        { type: 'VERIFICATION', code: 'EMAIL', status: 'REQUIRED', timing: 'PRE_ORDER' },
        { type: 'MELD_KYC', code: 'MELD_KYC_APPROVED', status: 'WAIVED' },
        { type: 'EXTERNAL_KYC', code: 'STRIPE_IDENTITY', status: 'REQUIRED', timing: 'ORDER_CONTINUATION', reason: 'r' },
      ],
    });
    const { eligible, steps } = await read();
    expect(eligible).toBeUndefined();
    expect(steps.map((s) => [s.type, s.status, s.beforeOrder])).toEqual([
      ['VERIFICATION', 'required', true],
      ['MELD_KYC', 'unknown', true],
      ['EXTERNAL_KYC', 'required', false],
    ]);
    expect(steps[2]?.reason).toBe('r');
  });

  it('refuses an answer with no checklist', async () => {
    stubMeld(200, { serviceProvider: 'BANXA', legalAgreements: [] });
    await expect(read()).rejects.toBeInstanceOf(Refusal);
  });
});
