import { describe, expect, it, vi } from 'vitest';

import type { AuditEvent, AuditLog } from '../src/audit.js';
import { Refusal, reject } from '../src/contract.js';
import { parseConfig, type Config } from '../src/config.js';
import { activeCatalog } from '../src/meld/catalog.js';
import type { HealthKey } from '../src/health/transition.js';
import { MeldHttpError } from '../src/meld/client.js';
import { Onramp } from '../src/onramp.js';
import type { Corridor, CountryRow, Discovery, MethodLimit, ProviderLimit } from '../src/meld/discovery.js';
import type {
  FundingRail,
  MeldTransactionReader,
  RailName,
  RailQuote,
  RailSession,
  RailSessionInput,
  RailTransaction,
} from '../src/rail.js';
import { config, createRequest, fakeStore, headlessConfig, sellQuoteBody, sellRequest } from './fixtures.js';

/** An `insecure_dev`-shaped caller. The alias is shared per product, so `proven` is false. */
const SUBJECT = { productId: 'app.dot', alias: 'dev:app.dot', proven: false };

/** A session body for a corridor the caller names, defaulting to the fixture's. */
const sessionBody = (over: Record<string, unknown> = {}) => createRequest({ destinationCurrencyCode: 'DOT', ...over });

const NOW = 1_700_000_000_000;

/** The Meld rail, reduced to what these tests touch: it quotes and opens a session without fuss. */
class FakeMeld implements FundingRail, MeldTransactionReader {
  provider: RailName = 'meld';
  async createSession(_input: RailSessionInput): Promise<RailSession> {
    return {
      providerSessionId: 'meld-1',
      settlementUrl: 'https://meldcrypto.com/session/meld-1',
      hostedWidgetUrl: undefined,
      expiresAt: 1_800_000_000_000,
    };
  }
  async quote(_input: RailQuote): Promise<unknown[]> {
    return [{ serviceProvider: 'TRANSAK', sourceAmount: '50' }];
  }
  async transaction(id: string): Promise<RailTransaction> {
    return { id };
  }
}

class FakeAudit implements AuditLog {
  info = (_event: AuditEvent): void => undefined;
}

function method(over: Partial<MethodLimit> = {}): MethodLimit {
  return {
    paymentMethodType: 'CREDIT_DEBIT_CARD',
    category: 'card',
    min: '5',
    max: '3000',
    currency: 'USD',
    providers: [{ provider: 'TRANSAK', min: '5', max: '3000' }],
    ...over,
  };
}

/** A discovery double whose corridor/countries answers (or throws) are set per test. */
function fakeDiscovery(opts: {
  methods?: MethodLimit[];
  corridorThrows?: boolean;
  /** Throws a `Refusal` rather than a transport error: a corridor discovery can see is not offered. */
  corridorRefuses?: boolean;
  rows?: CountryRow[];
  /** Records every `direction` a call arrived with, so a test can assert it was threaded through. */
  directions?: string[];
} = {}): Discovery {
  return {
    corridor: async (country, fiat, crypto, direction): Promise<Corridor> => {
      opts.directions?.push(direction);
      if (opts.corridorRefuses) throw reject({ tag: 'RegionUnavailable' }, 'discovery refused the corridor');
      if (opts.corridorThrows) throw new Error('meld catalog unreachable');
      return { country, fiat, crypto, methods: opts.methods ?? [method()] };
    },
    corridorForCountry: async (country, crypto, direction): Promise<Corridor> => {
      opts.directions?.push(direction);
      if (opts.corridorThrows) throw new Error('meld catalog unreachable');
      return { country, fiat: 'CAD', crypto, methods: opts.methods ?? [method()] };
    },
    countries: async (_crypto, direction): Promise<CountryRow[]> => {
      opts.directions?.push(direction);
      return opts.rows ?? [{ country: 'US', name: 'United States' }];
    },
    // `corridorForCountry` above answers with a fixed fiat, so this agrees with it.
    defaultFiat: async (_country, direction): Promise<string> => {
      opts.directions?.push(direction);
      if (opts.corridorThrows) throw new Error('meld catalog unreachable');
      return 'CAD';
    },
  };
}

const build = (discovery: Discovery | undefined, cfg = config()) =>
  new Onramp(cfg, { meld: new FakeMeld() }, new FakeAudit(), fakeStore(), new FakeMeld(), () => NOW, () => 'funding-1', discovery);

/** The test config with `codes` as its offramp lanes. */
/** A config whose offramp lanes are these codes, each resolved through the installed catalog. */
const withLanes = (...codes: string[]) => {
  const c = config();
  const lane = (code: string) => {
    const found = activeCatalog().find(code);
    if (found === undefined) throw new Error(`No test asset is named "${code}".`);
    return { asset: found.asset, code, chain: found.chain };
  };
  return { ...c, supported: { ...c.supported, offramp_lanes: codes.map(lane) } };
};

const quoteBody = (over: Record<string, unknown> = {}) => ({
  country: 'US',
  fiat: 'USD',
  destinationCurrencyCode: 'DOT',
  sourceAmount: '50',
  paymentMethodType: 'CREDIT_DEBIT_CARD',
  ...over,
});

async function refusalOf(fn: () => Promise<unknown>): Promise<{ tag: string; code?: string }> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof Refusal) {
      const f = e.failure as { tag: string; value?: { code?: string } };
      const code = f.value?.code;
      return code === undefined ? { tag: f.tag } : { tag: f.tag, code };
    }
    throw e;
  }
  throw new Error('expected a Refusal');
}

describe('Onramp limit gate over live discovery', () => {
  // config() carries one floor: USDC_DOT / USD = 10 to 2000. DOT has none, so it
  // exercises the no-floor branch; USDC_DOT exercises the floor-tighten and inversion ones.
  const usdc = (over: Record<string, unknown> = {}) =>
    quoteBody({ destinationCurrencyCode: 'USDC_DOT', ...over });

  it('tightens the live bound with the configured floor (10 to 2000 beats 5 to 3000)', async () => {
    const svc = build(fakeDiscovery({ methods: [method({ min: '5', max: '3000' })] }));
    expect((await svc.quote(usdc())).quotes).toHaveLength(1);
  });

  it('uses the live bound as-is when no configured floor names that (code, currency)', async () => {
    // DOT has no floor in config(), so the corridor's own bound is returned.
    const svc = build(fakeDiscovery());
    expect((await svc.quote(quoteBody())).quotes).toHaveLength(1);
  });

  /**
   * The case this branch exists for, and the one the previous test did not reach.
   *
   * It passed `method({ min: '5', max: '3' })`, a corridor Meld reported backwards, which
   * executes the same line but is not the dangerous input. The dangerous input is an operator cap
   * sitting below the corridor's floor, because the old branch answered it by discarding the cap
   * and quoting the live bound. With `limits` at 10 to 2000 and a corridor of 5000 to 9000, a 6000
   * charge was permitted against a configured ceiling of 2000.
   */
  it('refuses a corridor whose live floor sits above the configured cap', async () => {
    const svc = build(fakeDiscovery({ methods: [method({ min: '5000', max: '9000' })] }));
    expect(await refusalOf(() => svc.quote(usdc({ sourceAmount: '6000' })))).toEqual({
      tag: 'Other',
      code: 'CORRIDOR_UNAVAILABLE',
    });
  });

  it('refuses a corridor whose live ceiling sits below the configured floor', async () => {
    // The same non-overlap from the other side: floor min 10 against a corridor capped at 5.
    const svc = build(fakeDiscovery({ methods: [method({ min: '1', max: '5' })] }));
    expect(await refusalOf(() => svc.quote(usdc()))).toEqual({
      tag: 'Other',
      code: 'CORRIDOR_UNAVAILABLE',
    });
  });

  it('refuses rather than propagating a corridor Meld itself reported inverted', async () => {
    // The old test's input. It is still a non-overlap, and returning it would have handed a
    // caller min 5 / max 3, a range no amount satisfies, instead of saying so.
    const svc = build(fakeDiscovery({ methods: [method({ min: '5', max: '3' })] }));
    expect((await refusalOf(() => svc.quote(usdc()))).code).toBe('CORRIDOR_UNAVAILABLE');
  });

  it('does not refuse when the ranges overlap at a single point', async () => {
    // Boundary: corridor 2000 to 9000 against floor 10 to 2000 leaves exactly 2000 buyable. `>`
    // rather than `>=` is what keeps this a quote instead of a refusal.
    const svc = build(fakeDiscovery({ methods: [method({ min: '2000', max: '9000' })] }));
    expect((await svc.quote(usdc({ sourceAmount: '2000' }))).quotes).toHaveLength(1);
  });

  it('refuses CURRENCY_UNSUPPORTED when no provider routes the corridor', async () => {
    const svc = build(fakeDiscovery({ methods: [] }));
    expect(await refusalOf(() => svc.quote(quoteBody()))).toEqual({
      tag: 'Other',
      code: 'CURRENCY_UNSUPPORTED',
    });
  });

  it('refuses PAYMENT_METHOD_UNSUPPORTED when the corridor lacks the chosen method', async () => {
    const svc = build(fakeDiscovery({ methods: [method({ paymentMethodType: 'SEPA', category: 'bank' })] }));
    expect(await refusalOf(() => svc.quote(quoteBody()))).toEqual({
      tag: 'Other',
      code: 'PAYMENT_METHOD_UNSUPPORTED',
    });
  });

  it('degrades to the configured floor when the catalog is unreachable', async () => {
    // corridor() throws (transport), so the gate falls back to config.limits, where USDC/USD is.
    const svc = build(fakeDiscovery({ corridorThrows: true }));
    expect((await svc.quote(usdc())).quotes).toHaveLength(1);
  });

  /**
   * A catalog outage must not refuse a quote for a corridor that has no fallback row.
   *
   * `config.limits` floors only USDC/USD, so every corridor discovery added (DOT in CAD, EUR
   * and the rest) has nothing to fall back to. Gating the read-only price path on the catalog
   * turned a blip in `/supported/*` into a refusal for exactly those corridors, while Meld's own
   * `/quote` was up and would have priced them.
   */
  it('still quotes an unfloored corridor while the catalog is down', async () => {
    const svc = build(fakeDiscovery({ corridorThrows: true }));
    expect((await svc.quote(quoteBody({ fiat: 'CAD', country: 'CA' }))).quotes).toHaveLength(1);
  });

  it('refuses a session for that same corridor while the catalog is down', async () => {
    // The other half of the split: a session is about to charge a card, so an outage is a reason
    // to refuse, and the empty fallback for CAD fails closed.
    const svc = build(fakeDiscovery({ corridorThrows: true }));
    expect((await refusalOf(() => svc.createSession(SUBJECT, sessionBody({ fiat: 'CAD', country: 'CA' }), 'req-1'))).tag)
      .toBe('RegionUnavailable');
  });
});

describe('Onramp.supported / supportedCountries', () => {
  it('returns the corridor and the country catalog when discovery is wired', async () => {
    const svc = build(fakeDiscovery({ rows: [{ country: 'CA', name: 'Canada' }] }));
    expect((await svc.supported('CA', 'DOT')).methods).toHaveLength(1);
    expect((await svc.supportedCountries('DOT')).map((r) => r.country)).toEqual(['CA']);
  });

  it('serves a headless buy only the methods a configured provider serves headless', async () => {
    const methods = [
      method({
        providers: [
          { provider: 'TRANSAK', min: '5', max: '3000' },
          { provider: 'BANXA', min: '20', max: '1000', headless: true },
        ],
      }),
      method({ paymentMethodType: 'ACH', category: 'bank' }),
    ];
    const svc = build(fakeDiscovery({ methods }), parseConfig(headlessConfig()));

    expect((await svc.supported('US', 'DOT', 'buy', 'headless')).methods).toEqual([
      { paymentMethodType: 'CREDIT_DEBIT_CARD', category: 'card', min: '20', max: '1000', currency: 'USD', availability: 'available' },
    ]);
    expect((await svc.supported('US', 'DOT')).methods.map((m) => m.min)).toEqual(['5', '5']);
  });

  it('refuses a headless catalog while headless is off', async () => {
    const svc = build(fakeDiscovery());
    const refused = { tag: 'Other', code: 'HEADLESS_UNAVAILABLE' };
    expect(await refusalOf(() => svc.supported('US', 'DOT', 'buy', 'headless'))).toEqual(refused);
    expect(await refusalOf(() => svc.supportedCorridors('DOT', 'buy', 'headless'))).toEqual(refused);
  });

  it('refuses an unknown crypto before probing', async () => {
    const svc = build(fakeDiscovery());
    expect((await refusalOf(() => svc.supported('US', 'NOPE'))).tag).toBe('WrongAssetOrChain');
  });

  it('answers DISCOVERY_UNAVAILABLE when discovery is not configured', async () => {
    const svc = build(undefined);
    expect(await refusalOf(() => svc.supported('US', 'DOT'))).toEqual({
      tag: 'Other',
      code: 'DISCOVERY_UNAVAILABLE',
    });
    expect(await refusalOf(() => svc.supportedCountries('DOT'))).toEqual({
      tag: 'Other',
      code: 'DISCOVERY_UNAVAILABLE',
    });
  });

  it('defaults an absent direction to buy, byte for byte with a caller written before sell existed', async () => {
    const directions: string[] = [];
    const svc = build(fakeDiscovery({ directions }));
    await svc.supported('US', 'DOT');
    await svc.supportedCountries('DOT');
    expect(directions).toEqual(['buy', 'buy']);
  });

  it('threads an explicit sell direction through to discovery', async () => {
    const directions: string[] = [];
    const svc = build(fakeDiscovery({ directions }));
    await svc.supported('US', 'DOT', 'sell');
    await svc.supportedCountries('DOT', 'sell');
    expect(directions).toEqual(['sell', 'sell']);
  });
});

describe('Onramp.supportedCorridors', () => {
  const pix = { paymentMethodType: 'PIX', category: 'bank' as const, min: '10', max: '5000', currency: 'BRL' };
  const payout = { paymentMethodType: 'PAYOUT_TO_BANK', category: 'bank' as const, min: '5', max: '1000', currency: 'BRL' };
  const available = { availability: 'available' };

  it('reads cached corridors from the store, off Meld, without needing discovery', async () => {
    const store = fakeStore();
    await store.upsertCorridor({ destination_currency_code: 'DOT', direction: 'buy', country: 'BR', name: 'Brazil', fiat: 'BRL', methods: [pix] });
    // No discovery wired: the bulk read is DB-backed.
    const svc = new Onramp(config(), { meld: new FakeMeld() }, new FakeAudit(), store, new FakeMeld(), () => NOW, () => 'funding-1', undefined);

    expect(await svc.supportedCorridors('DOT')).toEqual([
      { country: 'BR', name: 'Brazil', fiat: 'BRL', methods: [{ ...pix, ...available }] },
    ]);
  });

  it('serves a headless buy only the corridors with a headless method', async () => {
    const store = fakeStore();
    const stored = (country: string, name: string, provider: ProviderLimit) =>
      store.upsertCorridor({
        destination_currency_code: 'DOT',
        direction: 'buy',
        country,
        name,
        fiat: 'BRL',
        methods: [pix],
        method_providers: [{ paymentMethodType: 'PIX', providers: [provider] }],
      });
    await stored('BR', 'Brazil', { provider: 'BANXA', min: '10', max: '5000', headless: true });
    await stored('AR', 'Argentina', { provider: 'BANXA', min: '10', max: '5000' });
    const svc = new Onramp(parseConfig(headlessConfig()), { meld: new FakeMeld() }, new FakeAudit(), store, new FakeMeld(), () => NOW, () => 'funding-1', undefined);

    expect((await svc.supportedCorridors('DOT', 'buy', 'headless')).map((c) => c.country)).toEqual(['BR']);
    expect((await svc.supportedCorridors('DOT')).map((c) => c.country).sort()).toEqual(['AR', 'BR']);
  });

  it('leaves out the providers provider_exclusions names', async () => {
    const store = fakeStore();
    await store.upsertCorridor({
      destination_currency_code: 'DOT',
      direction: 'buy',
      country: 'BR',
      name: 'Brazil',
      fiat: 'BRL',
      methods: [pix],
      method_providers: [{ paymentMethodType: 'PIX', providers: [{ provider: 'BANXA', min: '10', max: '5000' }] }],
    });
    const cfg = config({ provider_exclusions: [{ provider: 'BANXA', reason: 'r' }] });
    const svc = new Onramp(cfg, { meld: new FakeMeld() }, new FakeAudit(), store, new FakeMeld(), () => NOW, () => 'funding-1', undefined);

    expect(await svc.supportedCorridors('DOT')).toEqual([{ country: 'BR', name: 'Brazil', fiat: 'BRL', methods: [] }]);
  });

  it('reads the sell row rather than the buy one when asked for direction sell', async () => {
    const store = fakeStore();
    await store.upsertCorridor({ destination_currency_code: 'DOT', direction: 'buy', country: 'BR', name: 'Brazil', fiat: 'BRL', methods: [pix] });
    await store.upsertCorridor({ destination_currency_code: 'DOT', direction: 'sell', country: 'BR', name: 'Brazil', fiat: 'BRL', methods: [payout] });
    const svc = new Onramp(config(), { meld: new FakeMeld() }, new FakeAudit(), store, new FakeMeld(), () => NOW, () => 'funding-1', undefined);

    expect(await svc.supportedCorridors('DOT')).toEqual([{ country: 'BR', name: 'Brazil', fiat: 'BRL', methods: [{ ...pix, ...available }] }]);
    expect(await svc.supportedCorridors('DOT', 'sell')).toEqual([
      { country: 'BR', name: 'Brazil', fiat: 'BRL', methods: [{ ...payout, ...available }] },
    ]);
  });

  // A store holding rows stamped at given times, for the freshness window; `fakeStore` stamps every row alike.
  const stampedStore = (rows: { country: string; direction?: 'buy' | 'sell'; at: number }[]) => {
    const store = fakeStore();
    store.readCorridors = async (code: string, direction: 'buy' | 'sell', freshAfter?: number) =>
      rows
        .filter((r) => (r.direction ?? 'buy') === direction && r.at >= (freshAfter ?? 0))
        .map((r) => ({ destination_currency_code: code, direction, country: r.country, name: r.country, fiat: 'BRL', methods: [pix], updated_at: r.at }));
    return store;
  };
  const HOUR = 3_600_000;
  const T = 2_000_000_000_000;
  const at = (store: ReturnType<typeof fakeStore>, now: number) =>
    new Onramp(config(), { meld: new FakeMeld() }, new FakeAudit(), store, new FakeMeld(), () => now, () => 'f', undefined);

  it('hides a stale corridor while a fresh one exists', async () => {
    const store = stampedStore([
      { country: 'BR', at: T },
      { country: 'MX', at: T - 10 * HOUR },
    ]);
    expect((await at(store, T).supportedCorridors('DOT')).map((r) => r.country)).toEqual(['BR']);
  });

  it('serves the last catalog written rather than none when nothing is fresh', async () => {
    const store = stampedStore([{ country: 'BR', at: T }]);
    // 10h on puts it outside the 6h buy window (3 x 2h); it is still served.
    expect((await at(store, T + 10 * HOUR).supportedCorridors('DOT')).map((r) => r.country)).toEqual(['BR']);
  });

  it('anchors the fallback window on the newest row, so a country already retired stays retired', async () => {
    const store = stampedStore([
      { country: 'BR', at: T },
      { country: 'AR', at: T - 2 * HOUR },
      { country: 'MX', at: T - 10 * HOUR },
    ]);
    expect((await at(store, T + 20 * HOUR).supportedCorridors('DOT')).map((r) => r.country)).toEqual(['BR', 'AR']);
  });

  it('stops serving the last catalog a day past the window, when a crypto stopped routing everywhere', async () => {
    const store = stampedStore([
      { country: 'BR', direction: 'buy', at: T },
      { country: 'BR', direction: 'sell', at: T },
    ]);
    // Buy: a 6h window plus a day's grace.
    expect((await at(store, T + 29 * HOUR).supportedCorridors('DOT')).map((r) => r.country)).toEqual(['BR']);
    expect(await at(store, T + 31 * HOUR).supportedCorridors('DOT')).toEqual([]);
    // Sell: its own 36h window plus the same day.
    expect((await at(store, T + 59 * HOUR).supportedCorridors('DOT', 'sell')).map((r) => r.country)).toEqual(['BR']);
    expect(await at(store, T + 61 * HOUR).supportedCorridors('DOT', 'sell')).toEqual([]);
  });

  it('returns no corridors when the refresh has never written one', async () => {
    expect(await at(stampedStore([]), T).supportedCorridors('DOT')).toEqual([]);
  });

  it('ages sell rows over three sell intervals (36h) and buy rows over three routes intervals (6h)', async () => {
    const store = stampedStore([
      { country: 'BR', direction: 'buy', at: T },
      { country: 'BR', direction: 'sell', at: T },
      { country: 'AR', direction: 'buy', at: T - 9 * HOUR },
      { country: 'AR', direction: 'sell', at: T - 30 * HOUR },
      { country: 'MX', direction: 'sell', at: T - 40 * HOUR },
    ]);
    // Buy keeps rows within 6h, sell within 36h, both measured back from now.
    expect((await at(store, T).supportedCorridors('DOT')).map((r) => r.country)).toEqual(['BR']);
    expect((await at(store, T).supportedCorridors('DOT', 'sell')).map((r) => r.country)).toEqual(['BR', 'AR']);
  });

  it('refuses an unknown crypto before reading', async () => {
    const svc = build(undefined);
    expect((await refusalOf(() => svc.supportedCorridors('NOPE'))).tag).toBe('WrongAssetOrChain');
  });
});

/** `sellQuoteBody`/`sellRequest` are built loosely (see `fixtures.ts`); cast at the call site,
 *  matching the pattern `onramp.test.ts` already uses for `sellRequest`. */
const asQuote = (body: Record<string, unknown>) => body as unknown as Parameters<Onramp['quote']>[0];
const asSession = (body: Record<string, unknown>) => body as unknown as Parameters<Onramp['createSession']>[1];

describe('Onramp limit gate on a sell: corridor/method checked, amount never gated', () => {
  /**
   * The decision this step made: `limitFor` runs for a sell too, so an unrouted corridor or an
   * unoffered payout method is refused locally, before any rail call -- exactly as a buy is. What
   * it does not do is compare the committed crypto amount against the corridor's (fiat) bound; see
   * `limitFor`'s own doc comment in `onramp.ts` for the full reasoning.
   */
  it('refuses CURRENCY_UNSUPPORTED for a sell corridor no provider routes', async () => {
    const svc = build(fakeDiscovery({ methods: [] }));
    expect(await refusalOf(() => svc.quote(asQuote(sellQuoteBody())))).toEqual({ tag: 'Other', code: 'CURRENCY_UNSUPPORTED' });
  });

  it('refuses PAYMENT_METHOD_UNSUPPORTED for a sell payout method the corridor does not offer', async () => {
    const svc = build(fakeDiscovery({ methods: [method({ paymentMethodType: 'PAYOUT_TO_CARD', category: 'card' })] }));
    expect(await refusalOf(() => svc.quote(asQuote(sellQuoteBody())))).toEqual({
      tag: 'Other',
      code: 'PAYMENT_METHOD_UNSUPPORTED',
    });
  });

  it('quotes a sell whose corridor and method both exist, at any amount, with no local bound applied', async () => {
    const svc = build(fakeDiscovery({ methods: [method({ paymentMethodType: 'PAYOUT_TO_BANK', category: 'bank', min: '1', max: '2' })] }));
    // An amount wildly outside the corridor's (fiat) min/max is still quoted: that bound does not
    // apply to a crypto amount, and no crypto-denominated one exists locally to apply instead.
    expect((await svc.quote(asQuote(sellQuoteBody({ cryptoAmount: '999999999.123456789012' })))).quotes).toHaveLength(1);
  });

  it('opens a sell session under the same corridor/method checks, still with no amount gate', async () => {
    const svc = build(fakeDiscovery({ methods: [method({ paymentMethodType: 'PAYOUT_TO_BANK', category: 'bank' })] }));
    const opened = await svc.createSession(SUBJECT, asSession(sellRequest()), 'req-sell-1');
    expect(opened.pinned.cryptoAmount).toBe('12.3456789012');
  });

  it('refuses a sell session locally for an unoffered method, before any rail call', async () => {
    const svc = build(fakeDiscovery({ methods: [method({ paymentMethodType: 'PAYOUT_TO_CARD', category: 'card' })] }));
    expect((await refusalOf(() => svc.createSession(SUBJECT, asSession(sellRequest()), 'req-sell-2'))).code).toBe(
      'PAYMENT_METHOD_UNSUPPORTED',
    );
  });

  it('passes the sell direction to discovery.corridor, not the buy corridor for the same crypto', async () => {
    const directions: string[] = [];
    const svc = build(fakeDiscovery({ methods: [method({ paymentMethodType: 'PAYOUT_TO_BANK', category: 'bank' })], directions }));
    await svc.quote(asQuote(sellQuoteBody()));
    expect(directions).toEqual(['sell']);
  });

  it('reaches Meld ungated during a discovery outage on a sell quote, same as a buy quote does', async () => {
    const svc = build(fakeDiscovery({ corridorThrows: true }));
    expect((await svc.quote(asQuote(sellQuoteBody()))).quotes).toHaveLength(1);
  });

  /**
   * Unlike a buy, a sell session also reaches Meld ungated during an outage: `config.limits` is a
   * fiat business-floor list, not a corridor/method existence table, so there is nothing for a
   * sell to fail closed against. This is the pre-existing posture (a sell skipped this whole gate
   * before direction-aware discovery existed), not a new hole; see `limitFor`'s doc comment.
   */
  it('reaches Meld ungated during a discovery outage on a sell session too', async () => {
    const svc = build(fakeDiscovery({ corridorThrows: true }));
    const opened = await svc.createSession(SUBJECT, asSession(sellRequest()), 'req-sell-3');
    expect(opened.pinned.cryptoAmount).toBe('12.3456789012');
  });
});

describe('a refusal from discovery is not an outage', () => {
  /**
   * The bare `catch` took everything, including a deliberate `Refusal`.
   *
   * Swallowing one answered a "this corridor is not offered" from `config.limits` (the single
   * source that cannot know whether Meld offers a corridor), so a refusal discovery raised
   * deliberately came back as a successful quote against a stale configured floor.
   */
  it('propagates a Refusal instead of degrading to the configured floor', async () => {
    const svc = build(fakeDiscovery({ corridorRefuses: true }));
    // USDC/USD is floored in config(), so the old bare catch quoted this successfully.
    expect((await refusalOf(() => svc.quote(quoteBody({ destinationCurrencyCode: 'USDC_DOT' })))).tag)
      .toBe('RegionUnavailable');
  });

  it('propagates it on the session path too, where the fallback would also have applied', async () => {
    const svc = build(fakeDiscovery({ corridorRefuses: true }));
    expect((await refusalOf(() => svc.createSession(SUBJECT, sessionBody({ destinationCurrencyCode: 'USDC_DOT' }), 'req-2'))).tag)
      .toBe('RegionUnavailable');
  });
});

describe('sell-only codes across the sell paths', () => {
  const SOL_CODE = 'USDT_SOLANA';

  it('accepts them on sell for supported, countries and corridors, and refuses them on buy', async () => {
    const svc = build(fakeDiscovery());
    expect((await svc.supported('US', SOL_CODE, 'sell')).crypto).toBe(SOL_CODE);
    expect(await svc.supportedCountries(SOL_CODE, 'sell')).toHaveLength(1);
    expect(await svc.supportedCorridors(SOL_CODE, 'sell')).toEqual([]);

    expect((await refusalOf(() => svc.supported('US', SOL_CODE))).tag).toBe('WrongAssetOrChain');
    expect((await refusalOf(() => svc.supportedCountries(SOL_CODE, 'buy'))).tag).toBe('WrongAssetOrChain');
    expect((await refusalOf(() => svc.supportedCorridors(SOL_CODE))).tag).toBe('WrongAssetOrChain');
  });

  it('quotes and opens a sell session, and refuses both on a buy', async () => {
    const svc = build(fakeDiscovery({ methods: [method({ paymentMethodType: 'PAYOUT_TO_BANK', category: 'bank' })] }), withLanes('DOT', SOL_CODE));
    expect((await svc.quote(asQuote(sellQuoteBody({ destinationCurrencyCode: SOL_CODE })))).quotes).toHaveLength(1);
    // No seller address: optional off Asset Hub.
    const opened = await svc.createSession(
      SUBJECT,
      asSession(sellRequest({ destinationCurrencyCode: SOL_CODE, walletAddress: undefined })),
      'req-sol',
    );
    expect(opened.pinned.cryptoAmount).toBe('12.3456789012');

    expect((await refusalOf(() => svc.quote(asQuote(quoteBody({ destinationCurrencyCode: SOL_CODE }))))).tag).toBe('WrongAssetOrChain');
    expect(
      (await refusalOf(() => svc.createSession(SUBJECT, asSession(sessionBody({ destinationCurrencyCode: SOL_CODE })), 'req-sol-buy'))).tag,
    ).toBe('WrongAssetOrChain');
  });

  it('refuses a sell of a code that is not a configured offramp lane, before any rail call', async () => {
    const discovery = fakeDiscovery({ methods: [method({ paymentMethodType: 'PAYOUT_TO_BANK', category: 'bank' })] });
    const svc = build(discovery, withLanes('DOT'));
    expect(await refusalOf(() => svc.quote(asQuote(sellQuoteBody({ destinationCurrencyCode: SOL_CODE }))))).toEqual({ tag: 'RegionUnavailable' });
    expect(
      await refusalOf(() =>
        svc.createSession(
          SUBJECT,
          asSession(sellRequest({ destinationCurrencyCode: SOL_CODE, walletAddress: undefined })),
          'req-sol-off',
        ),
      ),
    ).toEqual({ tag: 'RegionUnavailable' });
    // The lane still listed sells as before.
    expect((await svc.quote(asQuote(sellQuoteBody()))).quotes).toHaveLength(1);
  });

  it('refuses a seller address that is not one on the lane\'s own chain', async () => {
    // The provider refunds to it, so a malformed one is refused rather than sent.
    const svc = build(fakeDiscovery());
    await expect(
      svc.createSession(SUBJECT, asSession(sellRequest({ destinationCurrencyCode: SOL_CODE, walletAddress: 'x' })), 'req-sol-w'),
    ).rejects.toThrow();
  });
});

describe('Onramp offramp discovery', () => {
  const pix = { paymentMethodType: 'PIX', category: 'bank' as const, min: '10', max: '5000', currency: 'BRL' };
  const payout = { paymentMethodType: 'PAYOUT_TO_BANK', category: 'bank' as const, min: '5', max: '1000', currency: 'BRL' };
  const lanes: Config['supported']['offramp_lanes'] = [
    { asset: 'dot@assethub', code: 'DOT', chain: 'assethub' },
    { asset: 'usdt@solana', code: 'USDT_SOLANA', chain: 'solana' },
  ];
  const cfg = () => {
    const c = config();
    return { ...c, supported: { ...c.supported, offramp_lanes: lanes } };
  };

  it('merges cached sell corridors across lanes, listing every lane, and ignores buy rows', async () => {
    const store = fakeStore();
    const put = (code: string, direction: 'buy' | 'sell', country: string, name: string, methods: unknown[]) =>
      store.upsertCorridor({ destination_currency_code: code, direction, country, name, fiat: 'BRL', methods } as never);
    await put('DOT', 'sell', 'BR', 'Brazil', [payout]);
    await put('DOT', 'buy', 'AR', 'Argentina', [pix]);
    await put('USDT_SOLANA', 'sell', 'BR', 'Brazil', [{ ...payout, min: '1' }, pix]);
    await put('USDT_SOLANA', 'sell', 'AR', 'Argentina', [pix]);
    const svc = new Onramp(cfg(), { meld: new FakeMeld() }, new FakeAudit(), store, new FakeMeld(), () => NOW, () => 'f', undefined);

    const available = { availability: 'available' };
    const o = (lane: (typeof lanes)[number], x: typeof pix) => ({ ...lane, min: x.min, max: x.max, currency: x.currency, ...available });
    expect(await svc.offrampCorridors()).toEqual([
      {
        country: 'AR',
        name: 'Argentina',
        fiat: 'BRL',
        methods: [{ ...pix, ...available, lanes: [o(lanes[1] as never, pix)] }],
      },
      {
        country: 'BR',
        name: 'Brazil',
        fiat: 'BRL',
        methods: [
          { ...payout, min: '1', ...available, lanes: [o(lanes[0] as never, payout), o(lanes[1] as never, { ...payout, min: '1' })] },
          { ...pix, ...available, lanes: [o(lanes[1] as never, pix)] },
        ],
      },
    ]);
  });

  it('serves nothing for stale rows', async () => {
    const store = fakeStore();
    await store.upsertCorridor({ destination_currency_code: 'USDT_SOLANA', direction: 'sell', country: 'BR', name: 'Brazil', fiat: 'BRL', methods: [pix] });
    const svc = new Onramp(cfg(), { meld: new FakeMeld() }, new FakeAudit(), store, new FakeMeld(), () => 3_000_000_000_000, () => 'f', undefined);
    expect(await svc.offrampCorridors()).toEqual([]);
  });

  it('uses the sell interval for the offramp staleness window', async () => {
    const store = fakeStore();
    await store.upsertCorridor({ destination_currency_code: 'USDT_SOLANA', direction: 'sell', country: 'BR', name: 'Brazil', fiat: 'BRL', methods: [pix] });
    const at = (ms: number) => new Onramp(cfg(), { meld: new FakeMeld() }, new FakeAudit(), store, new FakeMeld(), () => 2_000_000_000_000 + ms, () => 'f', undefined);
    const HOUR = 3_600_000;
    expect(await at(10 * HOUR).offrampCorridors()).toHaveLength(1);
    expect(await at(40 * HOUR).offrampCorridors()).toEqual([]);
  });

  it('answers one country live, per lane in order, sell direction', async () => {
    const directions: string[] = [];
    const crypto: string[] = [];
    const discovery: Discovery = {
      ...fakeDiscovery({ directions }),
      corridorForCountry: async (country, code, direction) => {
        directions.push(direction);
        crypto.push(code);
        return { country, fiat: code === 'USDT_SOLANA' ? 'USD' : '', crypto: code, methods: code === 'USDT_SOLANA' ? [method({ providers: [{ provider: 'X', min: '5', max: '3000' }] })] : [] };
      },
    };
    const svc = new Onramp(cfg(), { meld: new FakeMeld() }, new FakeAudit(), fakeStore(), new FakeMeld(), () => NOW, () => 'f', discovery);
    const out = await svc.offramp('US');
    expect(crypto).toEqual(['DOT', 'USDT_SOLANA']);
    expect(directions).toEqual(['sell', 'sell']);
    expect(out).toEqual({
      country: 'US',
      fiat: 'USD',
      methods: [
        {
          paymentMethodType: 'CREDIT_DEBIT_CARD',
          category: 'card',
          min: '5',
          max: '3000',
          currency: 'USD',
          availability: 'available',
          lanes: [{ ...lanes[1], min: '5', max: '3000', currency: 'USD', availability: 'available' }],
        },
      ],
    });
  });

  it('counts a lane whose route read fails as having no methods, so the others still answer', async () => {
    const discovery: Discovery = {
      ...fakeDiscovery(),
      corridorForCountry: async (country, code) => {
        if (code === 'DOT') throw new Error('meld 429');
        return { country, fiat: 'USD', crypto: code, methods: [method({ providers: [{ provider: 'X', min: '5', max: '3000' }] })] };
      },
    };
    const svc = new Onramp(cfg(), { meld: new FakeMeld() }, new FakeAudit(), fakeStore(), new FakeMeld(), () => NOW, () => 'f', discovery);
    const out = await svc.offramp('US');
    expect(out.fiat).toBe('USD');
    expect(out.methods).toHaveLength(1);
    expect(out.methods[0]?.lanes).toEqual([{ ...lanes[1], min: '5', max: '3000', currency: 'USD', availability: 'available' }]);
  });

  it('rethrows the first failure when every lane fails, rather than answering empty', async () => {
    const discovery: Discovery = {
      ...fakeDiscovery(),
      corridorForCountry: async (_country, code) => {
        throw new Error(`meld down: ${code}`);
      },
    };
    const svc = new Onramp(cfg(), { meld: new FakeMeld() }, new FakeAudit(), fakeStore(), new FakeMeld(), () => NOW, () => 'f', discovery);
    await expect(svc.offramp('US')).rejects.toThrow('meld down: DOT');
  });

  it('reports a fiat with empty methods when nothing routes, and empty fiat when none is known', async () => {
    const mk = (fiat: string): Discovery => ({
      ...fakeDiscovery(),
      corridorForCountry: async (country, code) => ({ country, fiat, crypto: code, methods: [] }),
    });
    const a = new Onramp(cfg(), { meld: new FakeMeld() }, new FakeAudit(), fakeStore(), new FakeMeld(), () => NOW, () => 'f', mk('GBP'));
    expect(await a.offramp('GB')).toEqual({ country: 'GB', fiat: 'GBP', methods: [] });
    const b = new Onramp(cfg(), { meld: new FakeMeld() }, new FakeAudit(), fakeStore(), new FakeMeld(), () => NOW, () => 'f', mk(''));
    expect(await b.offramp('GB')).toEqual({ country: 'GB', fiat: '', methods: [] });
  });

  it('is a 503 without discovery', async () => {
    const svc = new Onramp(cfg(), { meld: new FakeMeld() }, new FakeAudit(), fakeStore(), new FakeMeld(), () => NOW, () => 'f', undefined);
    await expect(svc.offramp('US')).rejects.toBeInstanceOf(Refusal);
  });
});

describe('provider health', () => {
  const card = (min: string, max: string) => ({ paymentMethodType: 'CREDIT_DEBIT_CARD', category: 'card' as const, min, max, currency: 'USD' });
  const banxa = { provider: 'BANXA', min: '20', max: '15000' };
  const transak = { provider: 'TRANSAK', min: '5', max: '3000' };
  const both = method({ min: '5', max: '15000', providers: [banxa, transak] });

  /** A store holding Banxa down, as the probes recorded it in the sandbox. */
  const banxaDown = async () => {
    const store = fakeStore();
    await store.writeProviderHealth({
      provider: 'BANXA',
      direction: 'buy',
      category: 'card',
      scope: 'global',
      state: 'down',
      failures: 2,
      last_ok_at: null,
      last_failed_at: NOW,
      last_code: 'INCOMPATIBLE_REQUEST',
      last_request_id: null,
      updated_at: NOW,
      expires_at: NOW + 1,
    });
    return store;
  };
  const service = (store: ReturnType<typeof fakeStore>, discovery?: Discovery) =>
    new Onramp(config(), { meld: new FakeMeld() }, new FakeAudit(), store, new FakeMeld(), () => NOW, () => 'funding-1', discovery);

  it('bounds stored corridors by the providers that answer, and flags one where none does', async () => {
    const store = await banxaDown();
    const put = (country: string, fiat: string, providers: (typeof banxa)[]) =>
      store.upsertCorridor({
        destination_currency_code: 'DOT',
        direction: 'buy',
        country,
        name: country,
        fiat,
        methods: [card('5', '15000')],
        method_providers: [{ paymentMethodType: 'CREDIT_DEBIT_CARD', providers }],
      });
    await put('US', 'USD', [banxa, transak]);
    await put('DE', 'EUR', [banxa]);

    const corridors = await service(store).supportedCorridors('DOT');
    expect(corridors.find((c) => c.country === 'US')?.methods).toEqual([{ ...card('5', '3000'), availability: 'available' }]);
    expect(corridors.find((c) => c.country === 'DE')?.methods).toEqual([{ ...card('5', '15000'), availability: 'temporarily_unavailable' }]);
  });

  it('bounds a live corridor the same way', async () => {
    const svc = service(await banxaDown(), fakeDiscovery({ methods: [both] }));
    expect((await svc.supported('US', 'DOT')).methods).toMatchObject([{ min: '5', max: '3000', availability: 'available' }]);
  });

  it('refuses a session above the bound of the providers that answer', async () => {
    const body = sessionBody({ fiat: 'USD', country: 'US', sourceAmount: '10000.00', serviceProvider: 'TRANSAK' });
    const down = service(await banxaDown(), fakeDiscovery({ methods: [both] }));
    expect((await refusalOf(() => down.createSession(SUBJECT, body, 'req-1'))).tag).toBe('AboveMaximum');
    const healthy = service(fakeStore(), fakeDiscovery({ methods: [both] }));
    expect((await healthy.createSession(SUBJECT, body, 'req-2')).fundingRequestId).toBe('funding-1');
  });

  it('keeps the provider a session names in its bound, though probes have it down', async () => {
    const svc = service(await banxaDown(), fakeDiscovery({ methods: [both] }));
    const body = (sourceAmount: string, idempotencyKey: string) =>
      sessionBody({ fiat: 'USD', country: 'US', sourceAmount, serviceProvider: 'BANXA', idempotencyKey });
    expect((await svc.createSession(SUBJECT, body('10000.00', 'idem-high'), 'req-1')).fundingRequestId).toBe('funding-1');
    expect((await refusalOf(() => svc.createSession(SUBJECT, body('16000.00', 'idem-over'), 'req-2'))).tag).toBe('AboveMaximum');
  });

  it('serves every provider when health is disabled', async () => {
    const svc = new Onramp(config({ health: { enabled: false } }), { meld: new FakeMeld() }, new FakeAudit(), await banxaDown(), new FakeMeld(), () => NOW, () => 'funding-1', fakeDiscovery({ methods: [both] }));
    expect((await svc.supported('US', 'DOT')).methods).toMatchObject([{ max: '15000', availability: 'available' }]);
  });

  it('serves every provider when the health read fails', async () => {
    const store = fakeStore();
    store.readProviderHealth = async () => {
      throw new Error('connection refused');
    };
    const svc = service(store, fakeDiscovery({ methods: [both] }));
    expect((await svc.supported('US', 'DOT')).methods).toMatchObject([{ max: '15000', availability: 'available' }]);
  });
});

describe('reporting providers a live quote misses', () => {
  const both = method({ min: '5', max: '15000', providers: [{ provider: 'BANXA', min: '20', max: '15000' }, { provider: 'TRANSAK', min: '5', max: '3000' }] });
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  /** A rail whose quote answers or fails as given, and the suspicions the service reports. */
  const harness = (quote: FakeMeld['quote'], discovery = fakeDiscovery({ methods: [both] })) => {
    const rail = new FakeMeld();
    rail.quote = quote;
    const suspect = vi.fn<(keys: readonly HealthKey[]) => void>();
    const svc = new Onramp(config(), { meld: rail }, new FakeAudit(), fakeStore(), rail, () => NOW, () => 'f', discovery, suspect);
    return { svc, suspect };
  };

  it('reports a listed provider the quote did not offer, in the quoted country', async () => {
    const { svc, suspect } = harness(async () => [{ serviceProvider: 'TRANSAK' }]);
    await svc.quote(quoteBody({ sourceAmount: '100' }));
    await vi.waitFor(() => {
      expect(suspect).toHaveBeenCalledWith([{ provider: 'BANXA', direction: 'buy', category: 'card', scope: 'US' }]);
    });
  });

  it('asks the rail for headless offers and reports no provider they leave out', async () => {
    const quote = vi.fn(async (_input: RailQuote): Promise<unknown[]> => [{ serviceProvider: 'TRANSAK' }]);
    const { svc, suspect } = harness(quote);
    await svc.quote(quoteBody({ sourceAmount: '100', integration: 'headless' }));
    await settle();
    expect(quote.mock.calls[0]?.[0]).toMatchObject({ direction: 'buy', integration: 'headless' });
    expect(suspect).not.toHaveBeenCalled();
  });

  it('reports nothing when the amount is outside the missing provider\'s own limits', async () => {
    const { svc, suspect } = harness(async () => [{ serviceProvider: 'TRANSAK' }]);
    await svc.quote(quoteBody({ sourceAmount: '10' }));
    await settle();
    expect(suspect).not.toHaveBeenCalled();
  });

  it('reports the listed providers when the quote fails on a provider, and still refuses the quote', async () => {
    const { svc, suspect } = harness(async () => {
      throw new MeldHttpError(400, 'INCOMPATIBLE_REQUEST', '[BANXA] Incompatible request');
    });
    await expect(svc.quote(quoteBody({ sourceAmount: '100' }))).rejects.toBeInstanceOf(MeldHttpError);
    await vi.waitFor(() => {
      expect(suspect).toHaveBeenCalledWith(expect.arrayContaining([{ provider: 'BANXA', direction: 'buy', category: 'card', scope: 'US' }]));
    });
  });

  it('reports nothing when discovery fails after the quote', async () => {
    const discovery = fakeDiscovery();
    const { svc, suspect } = harness(async () => {
      discovery.corridor = async () => {
        throw new Error('meld catalog unreachable');
      };
      return [{ serviceProvider: 'TRANSAK' }];
    }, discovery);
    await svc.quote(quoteBody({ sourceAmount: '100' }));
    await settle();
    expect(suspect).not.toHaveBeenCalled();
  });

  it('reports nothing when the corridor no longer lists the quoted method', async () => {
    const discovery = fakeDiscovery({ methods: [both] });
    const { svc, suspect } = harness(async () => {
      discovery.corridor = async (country, fiat, crypto) => ({ country, fiat, crypto, methods: [] });
      return [{ serviceProvider: 'TRANSAK' }];
    }, discovery);
    await svc.quote(quoteBody({ sourceAmount: '100' }));
    await settle();
    expect(suspect).not.toHaveBeenCalled();
  });

  it('reports nothing when the quote fails on Meld itself', async () => {
    const { svc, suspect } = harness(async () => {
      throw new MeldHttpError(503);
    });
    await expect(svc.quote(quoteBody({ sourceAmount: '100' }))).rejects.toBeInstanceOf(MeldHttpError);
    await settle();
    expect(suspect).not.toHaveBeenCalled();
  });
});
