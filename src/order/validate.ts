/** The local checks a buy passes before anything is spent, shared by every way to place one. */
import type { Config } from '../config.js';
import { providerUnavailable, reject, Refusal } from '../contract.js';
import { isExcluded, type ProviderOffer } from '../exclusions.js';
import type { HealthView } from '../health/view.js';
import type { Corridor, Discovery, MethodCategory, MethodLimit } from '../meld/discovery.js';
import { toMinorUnits } from '../money.js';
import type { Direction } from '../rail.js';

/** A buy as the checks see it: who sells what, where, how, and for how much fiat. */
export interface BuyOffer extends ProviderOffer {
  currency: string;
  sourceAmount: string;
}

export const methodUnsupported = (detail: string) =>
  reject({ tag: 'Other', value: { code: 'PAYMENT_METHOD_UNSUPPORTED', message: 'That payment method is not available for this region.' } }, detail);

export class OrderValidator {
  constructor(
    private readonly cfg: Pick<Config, 'limits' | 'provider_exclusions'>,
    private readonly discovery: Discovery | undefined,
    private readonly health: () => Promise<HealthView>,
  ) {}

  refuseExcluded(offer: ProviderOffer): void {
    if (isExcluded(this.cfg.provider_exclusions, offer)) {
      throw providerUnavailable(`${offer.provider} is excluded by provider_exclusions.`);
    }
  }

  /** Refuses a buy from an excluded provider, in a corridor not served, or outside the amount bound. */
  async checkBuy(offer: BuyOffer): Promise<void> {
    this.refuseExcluded(offer);
    const { currency, sourceAmount } = offer;
    const limit = await this.buyLimit(offer.code, currency, offer.country, offer.paymentMethodType, 'refuse', offer.provider);
    // The threshold rides on the failure, so a client can show the bound it must meet.
    const amount = toMinorUnits(sourceAmount);
    if (amount < toMinorUnits(limit.min)) {
      throw reject({ tag: 'BelowMinimum', value: { amount: limit.min, currency } }, `${sourceAmount} is below the ${limit.min} minimum.`);
    }
    if (amount > toMinorUnits(limit.max)) {
      throw reject({ tag: 'AboveMaximum', value: { amount: limit.max, currency } }, `${sourceAmount} is above the ${limit.max} maximum.`);
    }
  }

  /** The category of the offer's method in the live corridor, or nothing when the catalog cannot be read. */
  async category(offer: BuyOffer): Promise<MethodCategory | undefined> {
    if (this.discovery === undefined) return undefined;
    return (await this.corridorMethod(this.discovery, offer.code, offer.currency, offer.country, offer.paymentMethodType, 'buy'))?.category;
  }

  /**
   * The live corridor's method, or the refusal that says why the corridor or the method is not
   * offered. Shared by `buyLimit` and `sellCorridorCheck` so the two refusal messages (and the
   * upstream call that produces them) cannot drift apart between directions.
   *
   * `undefined` means a catalog outage, and only that: a corridor Meld can see is genuinely not
   * offered always throws (`CURRENCY_UNSUPPORTED` for no route at all, `PAYMENT_METHOD_UNSUPPORTED`
   * for a route with no matching method), never returns quietly. Callers that degrade on outage
   * rely on that distinction.
   *
   * Assumes `discovery` is wired; callers check `this.discovery !== undefined` themselves; see
   * `buyLimit`.
   */
  async corridorMethod(
    discovery: Discovery,
    code: string,
    currency: string,
    country: string,
    method: string,
    direction: Direction,
  ): Promise<MethodLimit | undefined> {
    let corridor: Corridor | undefined;
    try {
      corridor = await discovery.corridor(country, currency, code, direction);
    } catch (error) {
      // A deliberate refusal is never a reason to fall back.
      //
      // A bare `catch` would turn everything the call can throw into "Meld is unreachable",
      // swallowing a `Refusal` raised inside discovery (a corridor it can see is not offered)
      // and answering from `config.limits`, the one source that cannot know. Parse failures do
      // not reach here, because the schemas fail closed to an empty catalog which surfaces below
      // as `CURRENCY_UNSUPPORTED`. What remains is transport, and only transport degrades.
      if (error instanceof Refusal) throw error;
      return undefined;
    }
    if (corridor.methods.length === 0) {
      // No provider routes this crypto to this (country, fiat) in this direction: the pair
      // cannot be bought, or sold, here.
      throw reject(
        { tag: 'Other', value: { code: 'CURRENCY_UNSUPPORTED', message: 'That currency is not available.' } },
        `No ${direction} route for ${code} in ${country}/${currency}.`,
      );
    }
    const offered = corridor.methods.find((m) => m.paymentMethodType === method);
    if (offered === undefined) {
      throw methodUnsupported(`Method ${method} not offered for ${direction} ${country}/${currency}/${code}.`);
    }
    return offered;
  }

  /**
   * The fiat amount bound for a buy: the live corridor's own `min`/`max`, tightened by a
   * configured `limits` floor. Or the refusal that says why not. Split out so `quote` asks the
   * same question `validate` does. Nothing in the answer depends on what happens between the two
   * calls, so an unsupported currency is worth refusing at the quote rather than at the moment of
   * charge.
   *
   * Limits are keyed by (code, currency): a caller's fiat picks which bounds apply, so a
   * destination can be offered in USD (card) and EUR (SEPA) at once.
   *
   * Buy-only by construction (there is no `direction` parameter): the corridor's published bound
   * is fiat, a buy's committed amount is fiat, and the two compare directly in minor units. See
   * `sellCorridorCheck` for why a sell does not share this function -- the reasoning is long
   * enough to live at that function instead of being repeated here.
   *
   * `onOutage` is what the two callers disagree about, and the disagreement is correct.
   *
   * A catalog outage is not evidence about a corridor. `/session` treats it as a reason to refuse:
   * it is about to charge a card, and the fallback `config.limits` is the operator's own safety net
   * for exactly that window; empty, it fails closed, which is the safe direction for a charge.
   *
   * `/quote` passes `ungate` because applying that same rule to a read-only price path invented an
   * outage the buyer did not have. `values.yaml` floors only DOT/USDC in USD, so every corridor
   * this discovery work added (CAD, EUR and the rest) has no fallback row, and a momentary blip
   * in `/supported/*` refused quotes for precisely the corridors the feature exists to serve, while
   * Meld's own `/quote` was up and would have answered. Nothing is charged by a quote, and Meld
   * still validates the amount when it prices it, so the honest answer is to let the upstream
   * decide rather than to manufacture a local refusal.
   */
  async buyLimit(
    code: string,
    currency: string,
    country: string,
    method: string,
    onOutage?: 'refuse',
    chosen?: string,
  ): Promise<{ min: string; max: string }>;
  async buyLimit(
    code: string,
    currency: string,
    country: string,
    method: string,
    onOutage: 'ungate',
  ): Promise<{ min: string; max: string } | undefined>;
  async buyLimit(
    code: string,
    currency: string,
    country: string,
    method: string,
    onOutage: 'refuse' | 'ungate' = 'refuse',
    chosen?: string,
  ): Promise<{ min: string; max: string } | undefined> {
    // Ground truth is Meld's live route catalog, not a hand-maintained list. The old static
    // `config.limits` refused any currency it did not enumerate, so a Canadian buyer met
    // `CURRENCY_UNSUPPORTED` for a CAD corridor Meld served the whole time. When discovery is
    // wired the real corridor is asked; a `config.limits` row then only tightens the live bound as
    // a business floor. When discovery is absent (or Meld's catalog is briefly unreachable), the
    // gate degrades to `config.limits`. That is the fallback allow-list, so a deployment wanting a
    // safety net during a discovery outage keeps it populated; with the default empty `limits` a
    // discovery outage fails closed (every code -> RegionUnavailable), the safe direction for a
    // charge gate.
    if (this.discovery !== undefined) {
      const corridorMethod = await this.corridorMethod(this.discovery, code, currency, country, method, 'buy');
      if (corridorMethod !== undefined) {
        // Bounded by the providers that answer and the one the session names. With none answering,
        // the full bound stays: health narrows what a session may charge, it never refuses one on
        // its own.
        const offered = (await this.health()).apply(corridorMethod, corridorMethod.providers, 'buy', country, chosen);
        // A configured (code, currency) row is a business floor that tightens the live bound.
        const floor = this.cfg.limits.find((l) => l.code === code && l.currency === currency);
        if (floor === undefined) return { min: offered.min, max: offered.max };
        const min = toMinorUnits(floor.min) > toMinorUnits(offered.min) ? floor.min : offered.min;
        const max = toMinorUnits(floor.max) < toMinorUnits(offered.max) ? floor.max : offered.max;
          // A floor that does not overlap the live bound is refused, not routed around.
          //
          // Returning the live bound instead would discard the operator's cap on the one path where it
          // decides how much a buyer can be charged: with `limits` at 10-2000 and a corridor of 5000-9000
          // the ranges share nothing, and quoting 5000-9000 charges 6000 against a ceiling of 2000.
          //
          // Widening is the wrong direction whichever way the non-overlap falls, so this refuses before any
          // charge and names both ranges, rather than overriding one silently.
        if (toMinorUnits(min) > toMinorUnits(max)) {
          throw reject(
            {
              tag: 'Other',
              value: {
                code: 'CORRIDOR_UNAVAILABLE',
                message: 'That amount range is not available for this region.',
              },
            },
            `Configured limit ${floor.min}-${floor.max} ${currency} does not overlap the live ` +
              `${offered.min}-${offered.max} ${currency} for ${country}/${code}.`,
          );
        }
        return { min, max };
      }
      // `offered` is undefined only when the catalog call threw: discovery is wired, so this is an
      // outage rather than a deployment without discovery. `/quote` declines to invent a refusal
      // from it; `/session` falls through to the fallback allow-list below.
      if (onOutage === 'ungate') return undefined;
    }
    return this.configLimitFor(code, currency);
  }

  /**
   * The static-config gate, the fallback when discovery is off or unreachable. This is the
   * behaviour the service shipped with: a real destination not configured here is
   * `RegionUnavailable`, a fiat not configured for it is `CURRENCY_UNSUPPORTED`.
   */
  private configLimitFor(code: string, currency: string): { min: string; max: string } {
    const forCode = this.cfg.limits.filter((l) => l.code === code);
    if (forCode.length === 0) {
      throw reject({ tag: 'RegionUnavailable' }, `No configured limits for ${code}.`);
    }
    const limit = forCode.find((l) => l.currency === currency);
    if (limit === undefined) {
      throw reject(
        { tag: 'Other', value: { code: 'CURRENCY_UNSUPPORTED', message: 'That currency is not available.' } },
        `Currency ${currency} is not configured for ${code}.`,
      );
    }
    return { min: limit.min, max: limit.max };
  }
}
