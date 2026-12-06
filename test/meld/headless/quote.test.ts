import { afterEach, describe, expect, it, vi } from 'vitest';

import { Refusal, quoteRequest } from '../../../src/contract.js';
import { MeldClient } from '../../../src/meld/client.js';
import { MeldHeadlessQuotes } from '../../../src/meld/headless/quote.js';
import { MeldRail } from '../../../src/meld/rail.js';
import { Secret } from '../../../src/secret.js';
import { quoteRequestBody } from '../../fixtures.js';
import { VERSION, send, stubMeld } from './stub.js';

const PARAMS = {
  countryCode: 'DE',
  sourceCurrencyCode: 'EUR',
  destinationCurrencyCode: 'USDC_DOT',
  sourceAmount: '50',
  paymentMethodType: 'SEPA',
};

const row = (serviceProvider: string, integrationMode: string | undefined) => ({
  serviceProvider,
  integrationMode,
  sourceAmount: 50,
  sourceCurrencyCode: 'EUR',
  destinationAmount: 53.08,
  destinationCurrencyCode: 'USDC_DOT',
});

const quotes = () => new MeldHeadlessQuotes(send(), ['BANXA', 'MERCURYO']);

afterEach(() => vi.unstubAllGlobals());

describe('MeldHeadlessQuotes', () => {
  it('asks only the configured providers for headless offers, at the headless version', async () => {
    const sent = stubMeld(200, { quotes: [] });
    await quotes().quote(PARAMS);
    expect(sent().version).toBe(VERSION);
    expect(`${sent().url.pathname}${sent().url.search}`).toBe('/payments/crypto/quote?integrationMode=HEADLESS');
    expect(sent().body).toEqual({ ...PARAMS, serviceProviders: ['BANXA', 'MERCURYO'] });
  });

  it('drops a widget offer and an offer from a provider it did not ask', async () => {
    stubMeld(200, {
      quotes: [row('BANXA', 'HEADLESS'), row('BANXA', 'WIDGET'), row('MERCURYO', undefined), row('UPHOLD', 'HEADLESS')],
    });
    const offers = await quotes().quote(PARAMS);
    expect(offers.map((o) => [o.serviceProvider, o.integrationMode])).toEqual([['BANXA', 'HEADLESS']]);
    expect(offers[0]?.destinationAmount).toBe('53.08');
  });

  it('has no offers when Meld has none', async () => {
    stubMeld(200, { message: 'No Valid Quote Combinations Found For Provided Quote Request.' });
    expect(await quotes().quote(PARAMS)).toEqual([]);
  });
});

describe('MeldRail, asked for headless offers', () => {
  const client = new MeldClient('https://api-sb.meld.io', new Secret('k'), '2025-01-01', 1_000);
  const input = { ...PARAMS, direction: 'buy', integration: 'headless' } as const;

  it('answers from the headless quotes, not the widget ones', async () => {
    const sent = stubMeld(200, { quotes: [row('BANXA', 'HEADLESS')] });
    expect(await new MeldRail(client, quotes()).quote(input)).toHaveLength(1);
    expect(sent().url.search).toBe('?integrationMode=HEADLESS');
  });

  it('refuses when headless is not enabled, before any call', async () => {
    const sent = stubMeld(200, { quotes: [] });
    await expect(new MeldRail(client).quote(input)).rejects.toBeInstanceOf(Refusal);
    expect(sent).toThrow(/never called/);
  });
});

describe('the quote request', () => {
  const parse = (overrides: Record<string, unknown>) => quoteRequest.safeParse(quoteRequestBody(overrides)).success;

  it('takes headless only for a buy on the meld rail', () => {
    expect(parse({ integration: 'headless' })).toBe(true);
    expect(parse({ integration: 'widget', rail: 'chainflip' })).toBe(true);
    expect(parse({ integration: 'headless', rail: 'chainflip' })).toBe(false);
    expect(
      parse({ integration: 'headless', direction: 'sell', sourceAmount: undefined, cryptoAmount: '1' }),
    ).toBe(false);
  });
});
