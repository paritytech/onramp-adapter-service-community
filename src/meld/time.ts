/** Below this an "epoch" value is not milliseconds: 2001-09-09, comfortably before Meld. */
const MIN_PLAUSIBLE_MILLIS = 1e12;
/** The ECMAScript time-value clip. `Number.isFinite` passes values `new Date()` cannot hold. */
const MAX_TIME_VALUE = 8.64e15;

/**
 * Meld's expiry as Unix milliseconds, or nothing.
 *
 * A guess is worse than an absence here: the consumer's session machine either kills a live
 * widget or walks a buyer into an expired session with card details already entered. So four
 * plausible-looking forms are refused rather than coerced: epoch seconds (which land in 1970),
 * ISO without an offset (shifted by the host's zone, differently per deployment), magnitudes
 * `Date` cannot hold, and a bare year that `Date.parse` would expand.
 */
export function toEpochMillis(value: string | number | null | undefined): number | undefined {
  const raw = typeof value === 'number' ? String(value) : value;
  if (typeof raw !== 'string') return undefined;

  if (/^\d+$/.test(raw)) {
    const millis = Number(raw);
    return millis >= MIN_PLAUSIBLE_MILLIS && millis <= MAX_TIME_VALUE ? millis : undefined;
  }

  // An explicit offset is required: without one `Date.parse` applies the host's zone, so the
  // same response means a different instant in every deployment.
  if (!/^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})$/.test(raw)) return undefined;
  const millis = Date.parse(raw);
  return Number.isFinite(millis) ? millis : undefined;
}
