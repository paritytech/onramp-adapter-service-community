import type { SupportedCorridorRow } from '../funding/store.js';
import type { Corridor, ProviderLimit } from '../meld/discovery.js';
import { widestBound, type Bound } from '../money.js';

/** Whether a provider stays in a method's roster. */
export type KeepProvider = (provider: ProviderLimit, paymentMethodType: string) => boolean;

type Method = Bound & { paymentMethodType: string };
type Roster = [ProviderLimit, ...ProviderLimit[]];

/** Each method bounded by the providers `keep` accepts. A method left with none is dropped. */
function narrow<M extends Method>(
  methods: readonly M[],
  rosterOf: (method: M) => readonly ProviderLimit[],
  keep: KeepProvider,
): { method: M; providers: Roster }[] {
  const out: { method: M; providers: Roster }[] = [];
  for (const method of methods) {
    const listed = rosterOf(method);
    const [first, ...rest] = listed.filter((provider) => keep(provider, method.paymentMethodType));
    if (first === undefined) continue;
    const providers: Roster = [first, ...rest];
    out.push({ method: providers.length === listed.length ? method : { ...method, ...widestBound(providers) }, providers });
  }
  return out;
}

/** A stored corridor narrowed to the providers `keep` accepts. A row without a roster keeps no method. */
export function narrowRow(row: SupportedCorridorRow, keep: KeepProvider): SupportedCorridorRow {
  const rosters = new Map((row.method_providers ?? []).map((entry) => [entry.paymentMethodType, entry.providers]));
  const kept = narrow(row.methods, (method) => rosters.get(method.paymentMethodType) ?? [], keep);
  return {
    ...row,
    methods: kept.map(({ method }) => method),
    method_providers: kept.map(({ method, providers }) => ({ paymentMethodType: method.paymentMethodType, providers })),
  };
}

/** A live corridor narrowed to the providers `keep` accepts. */
export const narrowCorridor = (corridor: Corridor, keep: KeepProvider): Corridor => ({
  ...corridor,
  methods: narrow(corridor.methods, (method) => method.providers, keep).map(({ method, providers }) => ({ ...method, providers })),
});

/** Accepts a provider that is in `providers` and serves the method headless. */
export const servesHeadless =
  (providers: readonly string[]): KeepProvider =>
  (provider) =>
    provider.headless === true && providers.includes(provider.provider.toUpperCase());
