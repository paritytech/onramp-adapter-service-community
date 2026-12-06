import { z } from 'zod';

import { toEpochMillis } from '../time.js';
import { MeldHttpError, readMeld, type MeldSend } from '../transport.js';

/** What the buyer states about themselves. It passes through to Meld and is never stored here. */
export interface CustomerProfile {
  firstName?: string | undefined;
  lastName?: string | undefined;
  /** `yyyy-MM-dd`. */
  dateOfBirth?: string | undefined;
  email?: string | undefined;
}

export type KycStart =
  /** A hosted page for the buyer. Never log or store the URL. */
  | { outcome: 'page'; url: string; expiresAt: number | undefined }
  /** Nothing to open: already approved, or in review. The checklist says which. */
  | { outcome: 'none' }
  /** Meld's verdict is final for this customer. */
  | { outcome: 'rejected'; reason: string | undefined };

export interface TermsAcceptance {
  externalCustomerId: string;
  provider: string;
  code: string;
  acceptedAt: Date;
  ipAddress: string;
}

const KYC_PROVIDER = 'SUMSUB';
const CUSTOMERS = '/accounts/customers';
const customerPath = (id: string, rest = ''): string => `${CUSTOMERS}/${encodeURIComponent(id)}${rest}`;

const created = z.object({ id: z.string().min(1) }).loose();

const kycStarted = z
  .object({
    url: z.url({ protocol: /^https$/ }).nullish(),
    status: z.string().nullish(),
    expiresAt: z.union([z.string(), z.number()]).nullish(),
  })
  .loose();

const profileBody = (profile: CustomerProfile): Record<string, unknown> => ({
  ...(profile.firstName === undefined && profile.lastName === undefined
    ? {}
    : { name: { firstName: profile.firstName, lastName: profile.lastName } }),
  dateOfBirth: profile.dateOfBirth,
  email: profile.email,
});

export class MeldCustomers {
  constructor(private readonly send: MeldSend) {}

  /** Meld returns the same customer for an `externalId` it has seen, so a repeat is safe. */
  async create(externalId: string, profile: CustomerProfile): Promise<string> {
    const body = await this.send('POST', CUSTOMERS, { externalId, ...profileBody(profile) });
    return readMeld(created, body, 'customer').id;
  }

  async update(customerId: string, profile: CustomerProfile): Promise<void> {
    await this.send('PATCH', customerPath(customerId), profileBody(profile));
  }

  /**
   * Starts or resumes identity verification, and names the providers Meld shares the result with.
   * An approved customer gets no page from the `POST`; the `PATCH` opens the page for the identity
   * fields a provider still misses.
   */
  async startKyc(customerId: string, providers: readonly string[]): Promise<KycStart> {
    const initiate = async (method: 'POST' | 'PATCH') =>
      readMeld(
        kycStarted,
        await this.send(method, customerPath(customerId, '/kyc/initiate'), {
          serviceProvider: KYC_PROVIDER,
          mode: 'HOSTED_URL',
          targetServiceProviders: providers,
        }),
        'KYC start',
      );
    try {
      let started = await initiate('POST');
      if (typeof started.url !== 'string' && started.status === 'APPROVED') started = await initiate('PATCH');
      return typeof started.url === 'string'
        ? { outcome: 'page', url: started.url, expiresAt: toEpochMillis(started.expiresAt) }
        : { outcome: 'none' };
    } catch (error) {
      if (error instanceof MeldHttpError && error.code === 'KYC_BLOCKED') {
        return { outcome: 'rejected', reason: error.detail };
      }
      if (error instanceof MeldHttpError && error.code === 'KYC_REVIEW_IN_PROGRESS') return { outcome: 'none' };
      throw error;
    }
  }

  async acceptTerms(acceptance: TermsAcceptance): Promise<void> {
    await this.send('POST', '/accounts/terms-of-service/acceptances', {
      externalCustomerId: acceptance.externalCustomerId,
      serviceProvider: acceptance.provider,
      code: acceptance.code,
      acceptedAt: acceptance.acceptedAt.toISOString(),
      ipAddress: acceptance.ipAddress,
    });
  }
}
