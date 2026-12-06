/**
 * The one place a request to Meld is made, and the only module that reads the API key.
 *
 * No retries and no circuit breaker: a retry on a call that creates something cannot distinguish
 * "Meld never saw it" from "Meld created it and the response was lost".
 */
import type { z } from 'zod';

import { upstreamUnavailable } from '../contract.js';
import type { Secret } from '../secret.js';

/**
 * Meld answered, and said no.
 *
 * The distinction that matters is whether Meld answered at all, not which status it chose.
 * An HTTP status means the request arrived and was understood well enough to be rejected (a
 * wrong key, a wrong path, wrong parameters), and none of those improve on their own. A
 * transport failure says nothing about the configuration and a rollout must survive it. So
 * this carries the status and each caller decides: fatal at boot, degraded at runtime.
 */
export class MeldHttpError extends Error {
  /**
   * Meld's own error code and human message from the response body when it sent them (e.g. code
   * `NO_VALID_QUOTES`, or a message "...below the minimum allowed, which is 18.00 EUR"). The
   * status alone cannot tell "no offer", "below minimum", and "malformed" apart (all three are
   * `400`), so a caller that must distinguish them reads these. Never a secret: it is Meld's
   * public error taxonomy, and the body is read without any header.
   *
   * `providerDetail` is the sub-provider's own sentence, from `serviceProviderDetails.message`.
   * It is carried separately rather than folded into `detail` because it is a different
   * statement by a different party: `detail` is Meld's, and on a sell the provider's is the only
   * place the actual threshold appears. **Operator-facing only.** It is prose that differs per
   * provider and per case, and on a sell the number in it is crypto-denominated, so it must not
   * become a wire value that a client reads as fiat. See `refusal.ts`.
   */
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly detail?: string,
    readonly providerDetail?: string,
    /** Meld's `requestId`, the reference its support asks for. */
    readonly requestId?: string,
  ) {
    super(`Meld answered HTTP ${String(status)}.`);
    this.name = 'MeldHttpError';
  }
}

export type MeldMethod = 'GET' | 'POST' | 'PATCH';

type Send<T> = (method: MeldMethod, path: string, payload?: unknown, idempotencyKey?: string) => Promise<T>;

/** A call at one fixed `Meld-Version`. With `idempotencyKey`, Meld answers a repeat with the first result. */
export interface MeldSend extends Send<unknown> {
  /**
   * The same call, read twice. `sent` keeps Meld's JSON numbers as numbers: for a payload that
   * goes on to Meld's SDK, which compares their type.
   */
  asSent: Send<{ body: unknown; sent: unknown }>;
}

export interface MeldCall {
  /** Sent as `Meld-Version`; Meld pins behaviour to it per call. */
  version: string;
  payload?: unknown;
  /** `false` omits the key: discovery returns the global provider set unkeyed. */
  authed?: boolean | undefined;
  /** Sent as `X-Idempotency-Key`. */
  idempotencyKey?: string | undefined;
}

export class MeldTransport {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: Secret,
    private readonly timeoutMs: number,
  ) {}

  at(version: string): MeldSend {
    const call = (payload: unknown, idempotencyKey: string | undefined): MeldCall => ({ version, payload, idempotencyKey });
    const send: Send<unknown> = (method, path, payload, key) => this.send(method, path, call(payload, key));
    const asSent: MeldSend['asSent'] = (method, path, payload, key) =>
      this.read(method, path, call(payload, key), (text) => ({ body: parseExact(text), sent: JSON.parse(text) as unknown }));
    return Object.assign(send, { asSent });
  }

  send(method: MeldMethod, path: string, call: MeldCall): Promise<unknown> {
    return this.read(method, path, call, parseExact);
  }

  private async read<T>(method: MeldMethod, path: string, call: MeldCall, parse: (text: string) => T): Promise<T> {
    const { payload, authed = true, idempotencyKey } = call;
    let response: Response;
    try {
      response = await fetch(new URL(path, this.baseUrl), {
        method,
        headers: {
          // The literal word BASIC precedes the key. This is not HTTP Basic auth and the value
          // is not base64; a plausible "fix" to either breaks every request.
          ...(authed ? { authorization: `BASIC ${this.apiKey.expose()}` } : {}),
          'Meld-Version': call.version,
          accept: 'application/json',
          ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
          ...(idempotencyKey === undefined ? {} : { 'X-Idempotency-Key': idempotencyKey }),
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        // A Meld API call has no legitimate redirect. Following one would forward some other
        // host's body to the caller through the two verbatim-forwarding routes. (undici already
        // strips `Authorization` cross-origin, so the key itself does not travel either way;
        // this closes the response leg.) A redirect now fails as a transport error, which is the
        // retryable `ProviderTimeout` degrade.
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (cause) {
      // Transport failure or timeout. Operator-facing only, and it may name the URL but never
      // a header, because that is where the key lives.
      throw upstreamUnavailable(
        `Meld ${method} ${path} failed: ${cause instanceof Error ? cause.message : 'unknown error'}`,
      );
    }

    if (!response.ok) {
      // Meld's error body carries its code under `error` on some responses and under `code` on
      // others. Both are read, `error` first, because reading only `error` discarded the code on
      // every body that uses the other spelling — which is every limit rejection in **both**
      // directions. An observed below-minimum body is
      // `{"code":"INVALID_AMOUNT_TOO_LOW","message":"[TRANSAK] Source amount is below the minimum
      // allowed","serviceProviderDetails":{"message":"Minimum sell amount should be more than or
      // equal to 0.00011648 BTC"}}`: no `error` key at all. This comment used to say such a body
      // "carries just the message", and that was a reading of the field this code happened to
      // look at rather than of the body. `refusal.ts` had to match on the message's wording as a
      // result; now it has the code, which is the stabler signal.
      //
      // `serviceProviderDetails.message` is read too, and kept apart from Meld's own message. On
      // a sell it is the only place the threshold appears, and it is crypto-denominated prose, so
      // it goes to the operator and never to the wire.
      let code: string | undefined;
      let detail: string | undefined;
      let providerDetail: string | undefined;
      let requestId: string | undefined;
      try {
        const body = (await response.json()) as {
          error?: unknown;
          code?: unknown;
          message?: unknown;
          serviceProviderDetails?: unknown;
          requestId?: unknown;
        };
        if (typeof body.error === 'string') code = body.error;
        else if (typeof body.code === 'string') code = body.code;
        if (typeof body.message === 'string') detail = body.message;
        if (typeof body.requestId === 'string') requestId = body.requestId;
        const provider: unknown = body.serviceProviderDetails;
        if (typeof provider === 'object' && provider !== null) {
          const nested = (provider as { message?: unknown }).message;
          if (typeof nested === 'string') providerDetail = nested;
        }
      } catch {
        // no JSON body; the status carries the signal on its own
      }
      throw new MeldHttpError(response.status, code, detail, providerDetail, requestId);
    }

    try {
      return parse(await response.text());
    } catch {
      // An HTML error page or an empty body throws here. Unhandled that becomes a 500 with an
      // upstream payload in the log, so it is caught and the text dropped.
      throw upstreamUnavailable(`Meld ${method} ${path} returned a body that is not JSON.`);
    }
  }
}

/** One place where an unreadable upstream body becomes an upstream failure. */
export function readMeld<T>(schema: z.ZodType<T>, body: unknown, what: string): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw upstreamUnavailable(`Meld returned an unreadable ${what}: ${parsed.error.message}`);
  }
  return parsed.data;
}

/**
 * Read an upstream body, keeping every number as the exact text Meld sent.
 *
 * `response.json()` makes a JSON number a double, which loses trailing zeros, adds exponents to
 * small values, and rounds past 2^53. Numbers in unnamed fields become strings too: a
 * proxy cannot tell which unknown field is money, and exactness matters more here than a JSON
 * type nothing in this service computes on.
 */
function parseExact(text: string): unknown {
  return JSON.parse(text, function (_key: string, value: unknown, context?: { source?: string }) {
    return typeof value === 'number' && context?.source !== undefined ? context.source : value;
  });
}
