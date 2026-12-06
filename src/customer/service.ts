import { randomUUID } from 'node:crypto';

import { providerUnavailable, reject, upstreamUnavailable } from '../contract.js';
import type { ChecklistOrder, MeldChecklist } from '../meld/headless/checklist.js';
import type { CustomerProfile, KycStart, MeldCustomers } from '../meld/headless/customers.js';
import { MeldHttpError } from '../meld/transport.js';
import { readinessOf, type Readiness } from './readiness.js';
import type { CustomerStore } from './store.js';

/** A customer Meld has created. */
export interface KnownCustomer {
  externalId: string;
  meldCustomerId: string;
  hasEmail: boolean;
}

/**
 * Meld's message can repeat what the buyer typed, so only its status and code go on.
 * A `400` or `422` is Meld's verdict on the data; anything else leaves the outcome open.
 */
async function quietly<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (cause) {
    if (!(cause instanceof MeldHttpError)) throw cause;
    const detail = `Meld answered HTTP ${String(cause.status)} ${cause.code ?? ''} (request ${cause.requestId ?? 'unknown'}).`;
    if (cause.status !== 400 && cause.status !== 422) throw upstreamUnavailable(detail);
    throw reject({ tag: 'Other', value: { code: 'CUSTOMER_REJECTED', message: 'The provider did not accept this request.' } }, detail);
  }
}

export class CustomerService {
  constructor(
    private readonly store: Pick<CustomerStore, 'ensure' | 'attach' | 'find' | 'markEmail'>,
    private readonly meld: Pick<MeldCustomers, 'create' | 'update' | 'startKyc' | 'acceptTerms'>,
    private readonly checklist: Pick<MeldChecklist, 'read'>,
    /** The headless providers this deployment offers. */
    private readonly providers: readonly string[],
    private readonly clock: () => number = Date.now,
  ) {}

  /**
   * Creates the Meld customer, or updates it with the fields given. The row comes first: its
   * external id makes a repeated or parallel create return the same Meld customer.
   */
  async register(keyHash: string, profile: CustomerProfile): Promise<void> {
    const row = await this.store.ensure(keyHash, randomUUID(), this.clock());
    const { meldCustomerId } = row;
    if (meldCustomerId === undefined) {
      await this.store.attach(keyHash, await quietly(() => this.meld.create(row.externalId, profile)));
    } else if (Object.values(profile).some((value) => value !== undefined)) {
      await quietly(() => this.meld.update(meldCustomerId, profile));
    }
    if (profile.email !== undefined) await this.store.markEmail(keyHash);
  }

  async known(keyHash: string): Promise<KnownCustomer> {
    const row = await this.store.find(keyHash);
    if (row?.meldCustomerId === undefined) {
      throw reject({ tag: 'Other', value: { code: 'CUSTOMER_REQUIRED', message: 'Register the customer first.' } }, 'no Meld customer for this key.');
    }
    return { externalId: row.externalId, meldCustomerId: row.meldCustomerId, hasEmail: row.hasEmail };
  }

  async readiness(keyHash: string, provider: string, order: ChecklistOrder): Promise<Readiness> {
    const { meldCustomerId, hasEmail } = await this.offered(keyHash, provider);
    return readinessOf(await quietly(() => this.checklist.read(meldCustomerId, provider, order)), hasEmail);
  }

  /** One receipt for each document, with the time and the address the buyer accepted from. */
  async acceptTerms(keyHash: string, provider: string, codes: readonly string[], ipAddress: string | undefined): Promise<void> {
    const { externalId } = await this.offered(keyHash, provider);
    if (ipAddress === undefined) {
      throw reject(
        { tag: 'Other', value: { code: 'CLIENT_ADDRESS_UNKNOWN', message: 'The public address of the buyer is not known.' } },
        'an acceptance needs the public address of the buyer; check server.trusted_proxy_cidrs.',
      );
    }
    const acceptedAt = new Date(this.clock());
    for (const code of codes) {
      await quietly(() => this.meld.acceptTerms({ externalCustomerId: externalId, provider, code, acceptedAt, ipAddress }));
    }
  }

  /** Meld shares the result with `provider` only. */
  async startKyc(keyHash: string, provider: string): Promise<KycStart> {
    const { meldCustomerId } = await this.offered(keyHash, provider);
    return quietly(() => this.meld.startKyc(meldCustomerId, [provider]));
  }

  private async offered(keyHash: string, provider: string): Promise<KnownCustomer> {
    if (!this.providers.includes(provider)) throw providerUnavailable(`${provider} is not in meld.headless.providers.`);
    return this.known(keyHash);
  }
}
