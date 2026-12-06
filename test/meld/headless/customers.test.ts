import { afterEach, describe, expect, it, vi } from 'vitest';

import { Refusal } from '../../../src/contract.js';
import { MeldCustomers } from '../../../src/meld/headless/customers.js';
import { MeldHttpError } from '../../../src/meld/transport.js';
import { VERSION, send, stubMeld } from './stub.js';

const customers = () => new MeldCustomers(send());
const PROFILE = { firstName: 'Ada', lastName: 'Byron', dateOfBirth: '1990-01-15', email: 'ada@example.test' };

afterEach(() => vi.unstubAllGlobals());

describe('MeldCustomers', () => {
  it('creates a customer under our external id, at the headless version', async () => {
    const sent = stubMeld(200, { id: 'cust-1', externalId: 'ext-1' });
    expect(await customers().create('ext-1', PROFILE)).toBe('cust-1');
    expect(sent()).toMatchObject({ method: 'POST', version: VERSION });
    expect(sent().url.pathname).toBe('/accounts/customers');
    expect(sent().body).toEqual({
      externalId: 'ext-1',
      name: { firstName: 'Ada', lastName: 'Byron' },
      dateOfBirth: '1990-01-15',
      email: 'ada@example.test',
    });
  });

  it('refuses a creation answer with no customer id', async () => {
    stubMeld(200, { externalId: 'ext-1' });
    await expect(customers().create('ext-1', {})).rejects.toBeInstanceOf(Refusal);
  });

  it('patches only the fields it is given', async () => {
    const sent = stubMeld(200, {});
    await customers().update('cust/1', { email: 'new@example.test' });
    expect(sent().method).toBe('PATCH');
    expect(sent().url.pathname).toBe('/accounts/customers/cust%2F1');
    expect(sent().body).toEqual({ email: 'new@example.test' });
  });

  it('records one accepted agreement with when and from where', async () => {
    const sent = stubMeld(200, {});
    await customers().acceptTerms({
      externalCustomerId: 'ext-1',
      provider: 'BANXA',
      code: 'TERMS_OF_SERVICE',
      acceptedAt: new Date('2026-12-06T10:33:03Z'),
      ipAddress: '203.0.113.24',
    });
    expect(sent().url.pathname).toBe('/accounts/terms-of-service/acceptances');
    expect(sent().body).toEqual({
      externalCustomerId: 'ext-1',
      serviceProvider: 'BANXA',
      code: 'TERMS_OF_SERVICE',
      acceptedAt: '2026-12-06T10:33:03.000Z',
      ipAddress: '203.0.113.24',
    });
  });

  describe('startKyc', () => {
    it('asks for a hosted page and names the providers to share with', async () => {
      const sent = stubMeld(200, { status: 'PENDING', url: 'https://in.sumsub.com/x', expiresAt: '2026-12-06T11:10:16Z' });
      expect(await customers().startKyc('cust-1', ['BANXA'])).toEqual({
        outcome: 'page',
        url: 'https://in.sumsub.com/x',
        expiresAt: Date.parse('2026-12-06T11:10:16Z'),
      });
      expect(sent().url.pathname).toBe('/accounts/customers/cust-1/kyc/initiate');
      expect(sent().body).toEqual({ serviceProvider: 'SUMSUB', mode: 'HOSTED_URL', targetServiceProviders: ['BANXA'] });
    });

    it('has no page for an approved customer with nothing to give', async () => {
      stubMeld(200, { status: 'APPROVED', url: null });
      expect(await customers().startKyc('cust-1', ['BANXA'])).toEqual({ outcome: 'none' });
    });

    it('opens the page for the identity fields an approved customer still misses', async () => {
      const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) =>
        Response.json({ status: 'APPROVED', url: init?.method === 'PATCH' ? 'https://in.sumsub.com/y' : null }),
      );
      vi.stubGlobal('fetch', fetchMock);
      expect(await customers().startKyc('cust-1', ['BANXA'])).toMatchObject({ outcome: 'page', url: 'https://in.sumsub.com/y' });
      expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'PATCH']);
    });

    it('has no page while a review runs', async () => {
      stubMeld(409, { code: 'KYC_REVIEW_IN_PROGRESS', message: 'in review' });
      expect(await customers().startKyc('cust-1', ['BANXA'])).toEqual({ outcome: 'none' });
    });

    it("passes on Meld's reason for a final rejection", async () => {
      stubMeld(422, { code: 'KYC_BLOCKED', message: "The customer's KYC was rejected as final" });
      expect(await customers().startKyc('cust-1', ['BANXA'])).toEqual({
        outcome: 'rejected',
        reason: "The customer's KYC was rejected as final",
      });
    });

    it('leaves any other refusal to the caller', async () => {
      stubMeld(403, { code: 'FORBIDDEN' });
      await expect(customers().startKyc('cust-1', ['BANXA'])).rejects.toBeInstanceOf(MeldHttpError);
    });

    it('refuses a page that is not https', async () => {
      stubMeld(200, { status: 'PENDING', url: 'http://in.sumsub.com/x' });
      await expect(customers().startKyc('cust-1', ['BANXA'])).rejects.toBeInstanceOf(Refusal);
    });
  });
});
