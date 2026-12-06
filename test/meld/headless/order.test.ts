import { afterEach, describe, expect, it, vi } from 'vitest';

import { MeldHeadlessOrders } from '../../../src/meld/headless/order.js';
import { VERSION, send, stubMeld } from './stub.js';

const REQUEST = {
  reference: 'funding-1',
  customerId: 'cust-1',
  provider: 'BANXA',
  paymentMethodType: 'SEPA',
  countryCode: 'DE',
  sourceAmount: '50.00',
  sourceCurrencyCode: 'EUR',
  destinationCurrencyCode: 'DOT',
  walletAddress: '15oF4uVJwmo4TdGW7VfQxNLavjCXviqxT9S1MgbjMNHr6Sp5',
  clientIpAddress: '203.0.113.24',
};

const place = () => new MeldHeadlessOrders(send()).place(REQUEST);
const unknownOutcome = { failure: { tag: 'ProviderTimeout' } };

afterEach(() => vi.unstubAllGlobals());

describe('MeldHeadlessOrders.place', () => {
  it('files the order under the funding id, as reference and as idempotency key', async () => {
    const order = {
      id: 'order-1',
      responseKind: 'SESSION',
      paymentMethodResponseDetails: { renderMode: 'IFRAME', sdkSessionToken: 'token' },
    };
    const sent = stubMeld(200, order);

    expect(await place()).toEqual({ surface: 'card', orderId: 'order-1', checkout: order });
    expect(sent()).toMatchObject({ method: 'POST', version: VERSION, idempotencyKey: 'funding-1' });
    expect(sent().url.pathname).toBe('/crypto/order/headless/onramp');
    expect(sent().body).toEqual({
      customerId: 'cust-1',
      externalOrderId: 'funding-1',
      serviceProvider: 'BANXA',
      paymentMethodType: 'SEPA',
      countryCode: 'DE',
      sourceAmount: '50.00',
      sourceCurrencyCode: 'EUR',
      destinationCurrencyCode: 'DOT',
      destinationWalletAddress: REQUEST.walletAddress,
      clientIpAddress: '203.0.113.24',
    });
  });

  it("passes a card order on with Meld's JSON types, which its SDK compares", async () => {
    const headlessPresentation = { surface: 'VENDOR_SDK', protocol: 'BANXA_CHECKOUT', version: 1 };
    stubMeld(200, { id: 'order-1', responseKind: 'SESSION', paymentMethodResponseDetails: {}, headlessPresentation });

    expect(await place()).toMatchObject({ checkout: { headlessPresentation } });
  });

  it('reads bank details as text: an exact reference, an address on one line, the pay-by time', async () => {
    stubMeld(
      200,
      `{"id":"order-2","responseKind":"RECEIVING_BANK_DETAILS","expiresAt":"2026-12-06T11:26:33Z","paymentMethodResponseDetails":{
        "iban":"GB22CLJU04130729901797","reference":90071992547409931,"swiftBic":null,
        "beneficiaryAddress":{"streetLineOne":"Piet Heinkade 93B","city":"Amsterdam","unit":null}}}`,
    );

    expect(await place()).toEqual({
      surface: 'bank',
      orderId: 'order-2',
      instructions: { iban: 'GB22CLJU04130729901797', reference: '90071992547409931', beneficiaryAddress: 'Piet Heinkade 93B, Amsterdam' },
      expiresAt: Date.parse('2026-12-06T11:26:33Z'),
    });
  });

  it.each([
    ['an unknown kind', { id: 'order-3', responseKind: 'SDK_BOOTSTRAP', paymentMethodResponseDetails: { token: 't' } }],
    ['a bank order with no details', { id: 'order-3', responseKind: 'RECEIVING_BANK_DETAILS', paymentMethodResponseDetails: { iban: null } }],
    ['an order with no id', { responseKind: 'SESSION', paymentMethodResponseDetails: {} }],
  ])('leaves the outcome unknown for %s', async (_case, body) => {
    stubMeld(200, body);
    await expect(place()).rejects.toMatchObject(unknownOutcome);
  });
});
