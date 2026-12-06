import { describe, expect, it, vi } from 'vitest';

import { upstreamUnavailable } from '../../src/contract.js';
import { CustomerService } from '../../src/customer/service.js';
import { CustomerStore } from '../../src/customer/store.js';
import type { Checklist } from '../../src/meld/headless/checklist.js';
import type { KycStart } from '../../src/meld/headless/customers.js';
import { MeldHttpError } from '../../src/meld/transport.js';
import { withStore } from '../pg.js';

const HASH = `0x${'ab'.repeat(32)}`;
const NOW = 1_800_000_000_000;
const PROFILE = { firstName: 'Ada', email: 'ada@example.test' };
const ORDER = { paymentMethodType: 'SEPA', sourceCurrencyCode: 'EUR', sourceAmount: '50', destinationCurrencyCode: 'DOT', countryCode: 'DE' };
const READY: Checklist = { eligible: true, steps: [] };

/** Meld, reduced to what the service calls. `create` answers one id per external id, as Meld does. */
const fakeMeld = () => ({
  create: vi.fn(async (externalId: string, _profile: object) => `meld-${externalId}`),
  update: vi.fn(async (_id: string, _profile: object) => undefined),
  startKyc: vi.fn(async (_id: string, _providers: readonly string[]): Promise<KycStart> => ({ outcome: 'none' })),
  acceptTerms: vi.fn(async (_acceptance: object) => undefined),
  read: vi.fn(async (_id: string, _provider: string, _order: object) => READY),
});

/** A service over a real store, with a registered customer unless `fresh`. */
const withService = (run: (service: CustomerService, meld: ReturnType<typeof fakeMeld>, store: CustomerStore) => Promise<void>, fresh = false) =>
  withStore(async (funding) => {
    const meld = fakeMeld();
    const store = new CustomerStore(funding.db);
    const service = new CustomerService(store, meld, meld, ['BANXA'], () => NOW);
    if (!fresh) await service.register(HASH, {});
    await run(service, meld, store);
  });

const refusal = (code: string) => ({ failure: { value: { code } } });

describe('CustomerService.register', () => {
  it('makes one Meld customer from two parallel first calls', async () => {
    await withService(async (service, meld, store) => {
      await Promise.all([service.register(HASH, PROFILE), service.register(HASH, PROFILE)]);
      const externalIds = meld.create.mock.calls.map(([externalId]) => externalId);
      expect(new Set(externalIds).size).toBe(1);
      expect((await store.find(HASH))?.meldCustomerId).toBe(`meld-${String(externalIds[0])}`);
    }, true);
  });

  it('repairs a failed create on the next call', async () => {
    await withService(async (service, meld, store) => {
      meld.create.mockRejectedValueOnce(upstreamUnavailable('Meld did not answer.'));
      await expect(service.register(HASH, PROFILE)).rejects.toMatchObject({ failure: { tag: 'ProviderTimeout' } });
      await expect(service.readiness(HASH, 'BANXA', ORDER)).rejects.toMatchObject(refusal('CUSTOMER_REQUIRED'));

      await service.register(HASH, PROFILE);
      expect(meld.create.mock.calls[1]?.[0]).toBe(meld.create.mock.calls[0]?.[0]);
      expect((await store.find(HASH))?.meldCustomerId).toBeDefined();
    }, true);
  });

  it('updates a known customer only with fields to send', async () => {
    await withService(async (service, meld) => {
      await service.register(HASH, {});
      expect(meld.update).not.toHaveBeenCalled();
      await service.register(HASH, PROFILE);
      expect(meld.update).toHaveBeenCalledWith(await meld.create.mock.results[0]?.value, PROFILE);
      expect(meld.create).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    [400, refusal('CUSTOMER_REJECTED')],
    [503, { failure: { tag: 'ProviderTimeout' } }],
  ])("keeps Meld's message, which can repeat the buyer's data, out of a %i refusal", async (status, expected) => {
    await withService(async (service, meld) => {
      meld.update.mockRejectedValueOnce(new MeldHttpError(status, 'SOME_CODE', 'email ada@example.test is not valid', undefined, 'req-1'));
      await expect(service.register(HASH, PROFILE)).rejects.toMatchObject({
        ...expected,
        message: `Meld answered HTTP ${String(status)} SOME_CODE (request req-1).`,
      });
    });
  });
});

describe('CustomerService readiness steps', () => {
  it('reads the checklist of the Meld customer for one provider', async () => {
    await withService(async (service, meld) => {
      await service.register(HASH, PROFILE);
      expect(await service.readiness(HASH, 'BANXA', ORDER)).toEqual({ state: 'ready' });
      expect(meld.read).toHaveBeenCalledWith(await meld.create.mock.results[0]?.value, 'BANXA', ORDER);
    });
  });

  it('asks for an email until Meld has accepted one', async () => {
    await withService(async (service, meld) => {
      meld.update.mockRejectedValueOnce(new MeldHttpError(400));
      await expect(service.register(HASH, PROFILE)).rejects.toMatchObject(refusal('CUSTOMER_REJECTED'));
      expect(await service.readiness(HASH, 'BANXA', ORDER)).toEqual({ state: 'details', fields: ['email'] });
      await service.register(HASH, PROFILE);
      expect(await service.readiness(HASH, 'BANXA', ORDER)).toEqual({ state: 'ready' });
    });
  });

  it('refuses a provider this deployment does not offer, before any Meld call', async () => {
    await withService(async (service, meld) => {
      await expect(service.readiness(HASH, 'TRANSAK', ORDER)).rejects.toMatchObject(refusal('PROVIDER_UNAVAILABLE'));
      await expect(service.startKyc(HASH, 'TRANSAK')).rejects.toMatchObject(refusal('PROVIDER_UNAVAILABLE'));
      expect(meld.read).not.toHaveBeenCalled();
    });
  });

  it('records one receipt for each document, with the time and the address', async () => {
    await withService(async (service, meld) => {
      await service.acceptTerms(HASH, 'BANXA', ['TERMS_OF_SERVICE', 'PRIVACY_POLICY:US'], '203.0.113.24');
      const externalCustomerId = meld.create.mock.calls[0]?.[0];
      const receipt = { externalCustomerId, provider: 'BANXA', acceptedAt: new Date(NOW), ipAddress: '203.0.113.24' };
      expect(meld.acceptTerms.mock.calls.map(([acceptance]) => acceptance)).toEqual([
        { ...receipt, code: 'TERMS_OF_SERVICE' },
        { ...receipt, code: 'PRIVACY_POLICY:US' },
      ]);
    });
  });

  it('records no acceptance without the public address of the buyer', async () => {
    await withService(async (service, meld) => {
      await expect(service.acceptTerms(HASH, 'BANXA', ['TERMS_OF_SERVICE'], undefined)).rejects.toMatchObject(refusal('CLIENT_ADDRESS_UNKNOWN'));
      expect(meld.acceptTerms).not.toHaveBeenCalled();
    });
  });

  it('shares identity verification with the chosen provider only', async () => {
    await withService(async (service, meld) => {
      const rejected: KycStart = { outcome: 'rejected', reason: 'DOCUMENT_FORGED' };
      meld.startKyc.mockResolvedValueOnce(rejected);
      expect(await service.startKyc(HASH, 'BANXA')).toEqual(rejected);
      expect(meld.startKyc).toHaveBeenCalledWith(await meld.create.mock.results[0]?.value, ['BANXA']);
    });
  });
});
