import { describe, expect, it } from 'vitest';
import { NO_HEALTH } from '../../src/health/view.js';
import type { Corridor, Discovery } from '../../src/meld/discovery.js';
import { OrderValidator, type BuyOffer } from '../../src/order/validate.js';
import { config } from '../fixtures.js';

const OFFER: BuyOffer = { provider: 'BANXA', direction: 'buy', code: 'DOT', paymentMethodType: 'SEPA', country: 'DE', currency: 'EUR', sourceAmount: '50' };

const validator = (corridor?: () => Promise<Corridor>) =>
  new OrderValidator(config(), corridor && ({ corridor } as Pick<Discovery, 'corridor'> as Discovery), async () => NO_HEALTH);

describe('method category of a buy offer', () => {
  it('comes from the live corridor', async () => {
    const corridor = async (): Promise<Corridor> => ({
      country: 'DE',
      fiat: 'EUR',
      crypto: 'DOT',
      methods: [{ paymentMethodType: 'SEPA', category: 'bank', min: '5', max: '3000', currency: 'EUR', providers: [] }],
    });
    expect(await validator(corridor).category(OFFER)).toBe('bank');
  });

  it.each([
    ['no catalog is wired', undefined],
    ['the catalog cannot be read', async (): Promise<Corridor> => Promise.reject(new Error('unreachable'))],
  ])('is unknown when %s', async (_case, corridor) => {
    expect(await validator(corridor).category(OFFER)).toBeUndefined();
  });
});
