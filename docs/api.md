# HTTP API

Every route, its request and response shape, and the errors it returns.
See [README.md](../README.md) for what the service is and how to run it.

Twelve routes are authenticated by the JWT the handshake mints: `GET /assets`,
`POST /quote`, `POST /session`, `GET /supported`, `GET /supported/countries`,
`GET /supported/corridors`, `GET /supported/offramp`, `GET /supported/offramp/corridors`,
`GET /funding`, `GET /funding/:id`, `POST /funding/:id/cancel` and `GET /transaction/:id`. The
unauthenticated remainder is `GET /health`, `GET /meld/return` and the two handshake routes.

| Endpoint | Proxies | Purpose |
| --- | --- | --- |
| `POST /api/v1/auth/challenge` | none | Mints a fresh 56-byte blind challenge. No auth, rate-limited. |
| `POST /api/v1/auth/redeem` | none | Exchanges a challenge + ring-VRF proof for a JWT valid for `token_ttl_s`. Verifies against the People-chain commitment. |
| `POST /customer/challenge` | none | Headless only. A challenge for the caller's customer key. |
| `POST /customer/token` | none | Headless only. Exchanges a signed challenge for a customer token valid for `customer.token_ttl_s`. |
| `POST /customer` | `POST` or `PATCH /accounts/customers` | Headless only. Creates the buyer's Meld customer, or updates it. Identity data passes through and is not stored. |
| `GET /readiness` | `GET /crypto/onramp/{provider}/requirements` | Headless only. The one thing between the customer and an order with one provider. |
| `POST /readiness/terms` | `POST /accounts/terms-of-service/acceptances` | Headless only. Records the documents the buyer accepted. |
| `POST /readiness/kyc` | `POST`, then `PATCH /accounts/customers/{id}/kyc/initiate` for an approved customer | Headless only. The identity verification page for the buyer. |
| `GET /assets` | none | What Meld currently calls each asset this deployment serves, from the `assets` config: `{assets: [{asset, code, chain, deliverable}]}`. Clients send these codes rather than keeping their own copy. See "`GET /assets`" below. |
| `GET /supported/countries` | `GET /network-partner/supported/countries` | The region dropdown: every country Meld on-ramps (or off-ramps, on `direction: "sell"`), name-sorted. Read **unkeyed**, so it is deliberately wider than what this account can deliver; whether a country actually routes is answered per selection by `GET /supported`. |
| `GET /supported` | `GET /network-partner/supported/routes/...` | The payment methods and fiat min/max for one `(country, destination)`, with the country's default fiat resolved first. Empty `methods` means the corridor is not served here. The provider roster is dropped on the way out, because this service never names a provider. |
| `GET /supported/corridors` | none (reads a background cache) | Every deliverable corridor for one `(destinationCurrencyCode, direction)` in one payload: `{corridors: [{country, name, fiat, methods}]}`. Served from the `supported_corridors` table a background job refreshes from Meld, so the read is off Meld and off any per-country fan-out. Rows not refreshed within three routes passes are retired, but when none is fresh (a boot after a long idle, or a refresh that keeps failing) the last catalog written is served instead, windowed back from its newest row so an already-retired country stays retired, for up to a day past the freshness window. After that, and for a crypto the refresh has never written, it returns `[]`, which the client falls back from. Buy rows exist for every deliverable asset the config names (`dot@assethub`, `usdt@assethub`, `usdc@assethub`); sell rows for DOT and each offramp lane. **A browse surface, not a charge gate:** its `methods` bounds can be up to three refresh passes old, so re-read `GET /supported` for the selected country before validating an amount. Meld's caching guide says the same about the `supported/routes` data underneath it, and the charge gate reads that endpoint live rather than this table. |
| `GET /supported/offramp/corridors` | none (reads a background cache) | Sell corridors merged across the configured offramp lanes: `{corridors: [{country, name, fiat, methods: [{paymentMethodType, category, min, max, currency, lanes: [{asset, code, chain, min, max, currency}]}]}]}`. No query parameters (strict). See "Offramp lanes" below. |
| `GET /supported/offramp?country=XX` | none | One country's sell methods merged across the offramp lanes, read live: `{country, fiat, methods: [...]}`. Empty `methods` means nothing routes. Only `country` is accepted (strict). |
| `POST /quote` | `POST /payments/crypto/quote` | Offers with the full fee breakdown. |
| `POST /session` | `POST /crypto/session/widget` | Returns the widget URL to open, and persists a durable funding request. |
| `GET /transaction/:id` | `GET /payments/transactions/{id}` | Status, projected onto the five fields this service declares. |
| `GET /funding` | `?includeRefused=true` | The caller's open and past funding requests, newest first, capped at 100. **Locally refused requests are excluded by default**: `GET /supported` publishes Meld's live bound but not the tightening a `limits` row applies, so being refused is still how a caller learns the *effective* minimum, and a hundred of them would push the request the buyer is waiting on out of the window. |
| `GET /funding/:id` | none | One funding request's status + timeline + terms, and, on a live sell whose provider has disclosed one, the deposit address, amount and currency to send to. |
| `POST /funding/:id/cancel` | none | Withdraw a request the buyer no longer wants. Takes away the settlement surface; **does not conclude the request**, so a payment already in flight is still observed and still settles. Refused once a payment has been seen, or, on a sell, once a deposit address has been disclosed. Idempotent. |
| `GET /health` | none | Liveness. No auth. |
| `GET /meld/return` | `?flow=sell` | The completion page the widget redirects to, served from this origin so it frames cleanly. Posts `meld:paid` to its parent frame, or `meld:verified` with `?flow=sell` (the seller is back from KYC, nothing was paid). Carries no status and needs no auth; the caller's own `GET /funding/:id` poll stays authoritative. |

The discovery pair is proxied rather than left to the client because a keyed read is scoped to the
providers this account has onboarded, which is the set `POST /quote` will price, so the catalog
never advertises a corridor the quote would refuse. The country list is read unkeyed on purpose:
keyed, a buyer whose country the account cannot serve gets no row and no explanation.

All three `GET /supported*` routes take an optional `direction` (`"buy"` | `"sell"`), absent means
`"buy"`, exactly as `direction` does on `POST /quote` and `POST /session`. Meld reads a sell
corridor under a different upstream category (`CRYPTO_OFFRAMP` rather than `CRYPTO_ONRAMP`), with
the crypto and fiat legs in swapped positions in *that* upstream call's path -- purely a Meld-side
quirk this service absorbs; a caller only ever sees `?direction=sell` on the query string. A
country's default fiat is resolved differently for a sell too, because Meld has no `defaults`
endpoint for `CRYPTO_OFFRAMP` (it answers `404` for every country); the substitute is documented at
"Off-ramp corridor discovery" below.

`GET /supported` and `GET /supported/corridors` also take an optional `integration` (`"widget"` |
`"headless"`), absent means `"widget"`. `headless` is a buy only. It keeps a method only when a
provider in `meld.headless.providers` serves it without a widget (`headlessSupported` in Meld's
route), and the `min`/`max` are those providers' own. `GET /supported/corridors` then leaves out a
corridor with no such method. A row the refresh wrote before this flag was stored has no headless
method until the next routes pass. While `meld.headless.enabled` is `false` it is refused with
`HEADLESS_UNAVAILABLE`.

### Provider availability

Meld lists a provider once it is enabled on the account, whether or not it can price a request.
So this service probes each provider with quotes pinned to it (`health.*` in
[configuration](configuration.md)) and applies the result to every method `GET /supported`,
`GET /supported/corridors`, `GET /supported/offramp` and `GET /supported/offramp/corridors`
return:

- `availability` is `"available"` or `"temporarily_unavailable"`, on every method and on every
  off-ramp lane.
- An available method's `min` and `max` span only the providers currently answering. With Banxa
  down and Transak up, a US card method reads `5` to `3000` USD rather than `5` to `15000`.
- A method none of whose providers answers is `"temporarily_unavailable"` and keeps its last
  bound. It is not offered right now, which differs from a method that is absent because no
  provider serves it at all.
- An off-ramp method is available when one of its lanes is, and its bound spans the available
  lanes.
- Health is kept per provider, direction and method category (`card`, `bank`, `wallet`,
  `other`). A provider down for card buys still serves bank buys and every sell.
- A provider can be down in one country only. When a live `POST /quote` lacks an offer from a
  provider the corridor lists, and the amount is within that provider's limits, the probes check
  that provider for that direction and method category everywhere and then in that country.

A probe proves that a provider prices a request, not that its widget, KYC or settlement works.
Each stored result expires after three times the time between two probes of its provider,
direction and category, and a pause after Meld throttles a probe pushes every expiry back by the
pause. When probes stop reaching a conclusion, a down provider counts as available again once its
result expires. `POST /session` checks the amount against the same narrowed bound, except that
the `serviceProvider` it names always counts: that provider comes from the live offers of
`POST /quote`, which does not filter by availability, and a live offer outranks a probe. With
Banxa down, a 10000 USD card session naming Banxa is checked against `5` to `15000`, and one naming
Transak against `5` to `3000`. When every provider is down the full bound applies, so availability
never refuses a session on its own.

A provider ruled out by `provider_exclusions` is a deployment's decision, not a probe result: it is
absent from every corridor, its offers are dropped from `POST /quote`, and `POST /session` refuses
it with `PROVIDER_UNAVAILABLE`.

## Bounds a caller will meet

- Request body limit **16 KiB**. Whole request and idle connection bounded by
  `server.request_timeout_ms`.
- CORS allows **`GET` and `POST` only**, against an allowlist. Never a wildcard: any page could
  otherwise spend the operator's Meld quota from a visitor's browser. An empty allowlist disables
  browser access entirely.
- `GET /funding` returns at most **100 rows**, newest first, and does not page.
- Rate limited per proven person where one exists (`per_person_max`, default 120) and per calling
  address otherwise (`per_address_max`, default 30), with a `429` carrying `retry-after`.
  `/health` is exempt, so a throttled instance cannot be declared dead.
- The per-person alias is contextual on the product id and on the People collection, so the
  effective ceiling is `per_person_max x allowed_products.length x collections.length`. See
  threat model R13.
- Every authenticated call carries `Authorization: Bearer <JWT>`. `Meld-Version` is added
  server-side, and the Meld key never reaches a client.

Field names are the caller's, which are mostly Meld's: `country`, `fiat`,
`destinationCurrencyCode`, `sourceAmount`, `paymentMethodType`. Operator configuration stays
snake_case. `fiat` is three letters, any case, and is refused `400` when it names a crypto code
this deployment serves: Meld's code for DOT is `DOT`, the same shape as a fiat.

## `direction`: buy and sell

`POST /quote` and `POST /session` both take an optional `direction`, `"buy"` or `"sell"`.
**Absent means `buy`**, so a caller written before sell existed is unchanged, byte for byte, in
both request and response.

**`destinationCurrencyCode` names the crypto leg and `fiat` names the fiat leg in both
directions.** On a sell the crypto is what the seller sends, so `destinationCurrencyCode` reads
backwards. It is deliberate: one vocabulary across the surface, and no translation layer to be
wrong about which currency an amount is in.

The amount is the field that changes, and it is a different field rather than the same one
reinterpreted:

| | buy | sell |
| --- | --- | --- |
| amount field | `sourceAmount`, the fiat charged | `cryptoAmount`, the crypto sold |
| format | decimal, at most **2** fraction digits | exact decimal, kept as a string end to end and never rounded or parsed; **this service accepts** up to 30 fraction digits (see the note below on what the provider has been observed to accept) |
| `walletAddress` | **required** on `/session`: where the crypto is delivered | the seller's **own** address, the one the crypto is sent from and the provider refunds to, never a destination (the provider issues the deposit address after the session exists). Optional, but Banxa refuses a sell without it; normalised on an Asset Hub lane (`DOT`, `USDT_DOT`, `USDC_DOT`) and checked in that chain's form elsewhere. A malformed one is `400 INVALID_ADDRESS` |

**What "30 fraction digits" is and is not a promise about.** 30 is this service's own accepted
bound, chosen to be wider than any asset's precision so that nothing is ever silently truncated on
the way through — the value is stored and forwarded as the exact string you send and is never
parsed into a number anywhere. It is **not** a statement about what the provider will accept or
honour. The provider has been observed echoing 18 fraction digits back verbatim, with no
truncation, rounding or exponent — but that was observed on BTC and ETH, and **the precision the
provider applies to the Asset Hub assets this service delivers has not been observed at all**,
because no onboarded provider currently off-ramps them. Send your asset's natural precision (DOT
has 10; Asset Hub USDC and USDT have 6). A value finer than the provider's own precision may be
rounded by it, and on a sell the amount you commit is the amount you will be expected to send
on-chain, so a rounding difference there is a payout that does not complete.

`cryptoAmount` must be greater than zero: `"0"` and `"0.00000000"` are refused. On a sell there
is no amount gate behind this one (the corridor's published limits are fiat while the committed
amount is crypto), so this is the only check a zero meets.

**The amount string is the identity, not the number it denotes.** The idempotency comparison is
exact string equality, so `"1.5"` and `"1.50"` are *different requests*: a client that reuses a
key but reformats the amount on retry gets `409 IDEMPOTENCY_KEY_REUSED`, not a replay. That is
deliberate, and it is the safe direction to fail — the alternative is parsing two spellings into
one number and handing back a settlement surface committed to the other one. Send the same
bytes on a retry that you sent the first time.

The wrong combination is **refused, not ignored**: a sell carrying `sourceAmount`, a buy carrying
`cryptoAmount`, or either direction missing its own amount, is a local `400 MALFORMED_REQUEST`
before any upstream call.

**The Meld rail serves a sell.** Chainflip still refuses one with
`400 Other{ DIRECTION_UNSUPPORTED }`, permanently: it has no fiat leg to pay a seller from, and no
amount of waiting changes that.

### What a sell does get locally, and what it does not

**Corridor and payment-method existence, checked locally, exactly as a buy's are.** `POST /quote`
and `POST /session` both ask the live sell corridor for `(country, fiat, destination)`: an
unrouted corridor is refused `400 Other{ CURRENCY_UNSUPPORTED }` and an unoffered payout method is
refused `400 Other{ PAYMENT_METHOD_UNSUPPORTED }`, before any Meld call. This is newly correct
rather than newly present -- an earlier build either skipped this check for a sell entirely, or (had
it reused the buy corridor's route path unswapped) would have silently read every sell corridor as
`[]` and refused all of them as unsupported regardless of the truth. Sell corridor discovery reads
the right upstream shape now: a different category (`CRYPTO_OFFRAMP`), the route path's crypto and
fiat positions swapped from a buy's, and a country's default fiat resolved from a different
endpoint (see the note at the top of this section).

**No local amount gate.** A buy's minimum and maximum come from the live corridor catalog,
tightened by a configured `limits` row, and both are **fiat**. A sell commits crypto, and the live
corridor's published bound is still fiat -- Meld was verified to publish an off-ramp route's limit
in the *payout* currency, not the crypto sold -- so there is no local bound to compare a sell's
amount against that would mean anything: comparing a DOT figure to a GBP bound in minor units is a
number, not a check. Nor does `limits` carry a crypto-denominated variant to fall back to. So a
sell's amount meets exactly two local checks: its shape, and that it is greater than zero. Corridor
and method existence are a different question from the amount, and are answered locally as above;
only the amount itself is not.

The bound that does apply to the amount is the **provider's**, enforced when Meld is called, and it
is crypto-denominated. It comes back as the same `BelowMinimum` / `AboveMaximum` tags a buy would
get locally — but **without a `value`**. On a buy that tag carries `{ amount, currency }` in fiat; on
a sell the provider states the threshold in crypto ("minimum sell amount ... 0.00011648 BTC") and
the failure type has nowhere to say which kind of currency a threshold is in, so putting a crypto
figure in the field every other producer fills with fiat would be a specific false statement rather
than a missing one. A sell that is out of bounds therefore gets the correct tag and no number. The
figure is in the operator's log against the `request_id`.

Two practical consequences: a sell is refused for being out of bounds **upstream, not locally**, so
it costs one provider call to find out; and a client cannot render "the minimum is X" on a sell. A
sell *is* refused locally, at zero provider cost, for a corridor or a payment method this account
does not serve at all.

**During a discovery outage, a sell reaches Meld ungated, on both `/quote` and `/session`.** A buy's
outage policy differs by route (`/quote` degrades to letting Meld decide; `/session` fails closed to
`config.limits`) because `config.limits` is a real fallback for a buy. It is not one for a sell: it
is a fiat business-floor list, not a corridor/method existence table, so there is nothing for a sell
to widen or fail closed against during an outage. This is the pre-existing posture -- a sell skipped
this whole gate before direction-aware discovery existed to check it -- not a new hole opened by
this document's own corridor/method claim above.

### The deposit address

Once the seller clears KYC in the provider's widget, Meld issues a deposit address on the
transaction record and this service's worker reads it back on a later poll -- the address does not
exist at session creation and can arrive minutes to hours afterwards. `GET /funding/:id` then
carries a `deposit` object (`address`, `amount`, `currency`, `memo` if the asset needs one, and
`observedAt`); see `GET /funding/:id` below for the exact shape and its disclosure rule.

How it is read, as Meld advises for a sell:

- **The session first.** A sell's transaction is fetched from Meld's per-session path,
  `GET /payments/transactions/sessions/{sessionId}`, with the session id this service was given at
  creation. Until the provider has a transaction Meld answers `404`
  `TRANSACTION_FETCH_BY_SESSION_NOT_YET_CREATED_WITH_PROVIDER`, which reads as "nothing yet"; the
  worker then falls back to the reference search (`?externalSessionIds=`) a buy is observed on. Any
  other failure of the session lookup falls back the same way, so only the reference search failing
  as well fails the poll.
- **The address under either name.** From `Meld-Version` 2025-03-04 it is
  `cryptoDetails.destinationWalletAddress`, before that `offrampDestinationWalletAddress`; the worker
  reads `destinationWalletAddress ?? offrampDestinationWalletAddress`, so the configured version can
  move without disclosure going quiet. `sourceWalletAddress` and `sessionWalletAddress` are the
  seller's own wallet and are never read.
- **The amount and the asset as the provider states them.** The transaction's `sourceAmount` and
  `sourceCurrencyCode`, never the row's own terms standing in for them: Meld's instruction is to read
  the token, the amount and the address off the transaction and send exactly that, and a caller
  holding the terms it agreed to can only refuse a difference it is shown. Nothing is disclosed
  until the transaction names all three, and a transaction that has already ended when it is first
  seen discloses nothing.
- **The preferred flow.** A sell session asks for `redirectFlow: true`, so Alchemy Pay, Banxa and
  Transak run KYC, take the payout details and send the seller back to `redirectUrl` instead of
  showing their own deposit address; the caller sends the funds once it reads the address here.
  `GET /meld/return?flow=sell` is the frameable landing for that, and says the seller is verified
  rather than that a payment arrived.

**The deposit is written once, never rewritten.** If a rail ever reports a *different* address for
a row that already has one, one that does not decode as an account at all, or the same address with
another amount (compared by value), asset or memo, the stored deposit is never overwritten, and
from then on it is **no longer disclosed**: the provider has moved away from what it named, a
caller may already have sent exactly that, and nothing here can tell which version the provider
stands behind. The disagreement is recorded (not thrown away), an operator can find it on the row
rather than grepping logs for it, and a real, unrelated state move riding alongside it still
applies. Each new disagreement is still logged loudly, at its own level. A malformed report
*before* any address landed does not withhold one the provider names later.

**Cancelling is refused once an address has been disclosed.** See `POST /funding/:id/cancel` below.

**What remains unverified.** Meld's preferred off-ramp flow names the fields read here
(`sourceCurrencyCode`, `sourceAmount`, `cryptoDetails.destinationWalletAddress`), but no sell has
yet been driven through this account far enough to produce a transaction: the sandbox never
settles a sell, since no provider receives crypto there, and the account this was built against
was reported to off-ramp no Asset Hub asset (under the `*_ASSETHUB` codes Meld used then). Unverified in practice: the status at which Meld
first discloses an address, the exact asset code it puts on a sell's transaction, and whether any
asset this service delivers needs the `memo` field, which no observed schema has a candidate for.

**A release gate for real money.** Before a sell corridor carries real money, one small production
sale for that asset must confirm that the disclosure carries the provider's asset code and amount
as getcash expects them. Until then a mismatch fails safe: a caller holding its own terms refuses
the disclosure and nothing is sent, but every sale through that corridor would end that way. It is
a gate on *settlement*, not on *discovery*: `GET /supported*` answering a sell corridor (below) is
a separate step, and answering one honestly lets an integrator see a corridor is offered without
that being mistaken for a promise that a sale through it has ever completed.

### Off-ramp corridor discovery

`GET /supported/countries`, `GET /supported` and `GET /supported/corridors` all serve
`direction: "sell"`, reading Meld's off-ramp catalog directly rather than a hand-kept list. Three
things about how it is read differ from the buy path enough to be worth stating plainly, all
verified live against the sandbox:

- **The upstream category is different** (`CRYPTO_OFFRAMP` vs `CRYPTO_ONRAMP`), and so is the
  route path's argument order: a buy's fiat leg is the *source* in that path and the crypto is the
  *destination*; a sell's crypto is the source and the fiat is the destination. Getting this backwards
  answers `200` with an empty corridor for every sell corridor probed, indistinguishable from "not
  offered" -- there is no error to notice. This service builds the two paths from one function keyed
  only on `direction`, specifically so the two cannot be assembled from copy-pasted, subtly wrong
  halves.
- **A sell corridor's `min`/`max` are fiat**, the payout currency, exactly like a buy's -- Meld does
  not publish a crypto-denominated bound anywhere in this catalog. See "What a sell does get
  locally, and what it does not" above for what that means for the amount gate; it does not affect
  what `GET /supported` and `GET /supported/corridors` display, which is honestly the payout bound
  Meld publishes.
- **A country's default fiat for `GET /supported?direction=sell` is not read from Meld's `defaults`
  endpoint**, because that endpoint answers `404` for the off-ramp category, for every country
  tried. The substitute is Meld's `fiat-limits` catalog for `CRYPTO_OFFRAMP`, which carries a
  `currencyCode` per country and is read and cached the same way the country list is.

**What discovery being live does not mean: that a sell corridor is actually deliverable.** The
account this service was built against had exactly one onboarded provider, and that provider
off-ramped no Asset Hub asset at all -- a keyed sell-corridor read for DOT_ASSETHUB, USDC_ASSETHUB
or USDT_ASSETHUB (Meld's codes at the time, since renamed `DOT`, `USDC_DOT` and `USDT_DOT`) in any
country returned `methods: []` on this account, correctly. That is Meld's
account-level truth, surfaced honestly, not a defect in this service: `GET /supported` and
`GET /supported/corridors` answering "not offered" for a corridor genuinely not offered is the
whole point of asking live rather than hand-maintaining a list. The day a provider that off-ramps
these assets is onboarded, the same code starts returning it, without a deploy.

### Offramp lanes

A sell can settle through more than one crypto lane (USDT or DOT on Asset Hub, or a stablecoin sold
after a Chainflip swap). `supported.offramp_lanes` lists the lanes in preference order, and the two
`/supported/offramp*` routes answer "what can a seller in this country use" without the caller
picking a lane first.

The list is also the gate: a sell `/quote` or `/session` for a code that is not a configured lane is
refused `400 RegionUnavailable` before any rail call. Taking the Chainflip swap lanes out of the list
therefore turns the swap route off for every client, and a country only they routed answers with no
payout method.

Merge rule, per country: the set of countries is the union across lanes. For each
`paymentMethodType`, the method lists **every** configured lane (in configuration order) whose corridor
offers it, as `lanes: [{asset, code, chain, min, max, currency}]`, each with that lane's own limits. `asset`
is this service's own name for the lane's asset, which a Meld rename does not change; `code` is what a quote
or session for the lane must send. The method's
own `min` is the smallest lane `min` and its `max` the largest lane `max` (compared as exact decimals, the
original text is returned), and its `currency` is the country fiat. `name` and `fiat` come from the first
lane that has the country. Methods are ordered by first sight across lanes in configuration order. A client
picks a lane from `lanes` and checks the amount against that lane's limits.

```json
{
  "paymentMethodType": "PIX",
  "category": "bank",
  "min": "5",
  "max": "5000",
  "currency": "BRL",
  "lanes": [
    { "asset": "dot@assethub", "code": "DOT", "chain": "assethub", "min": "10", "max": "3000", "currency": "BRL" },
    { "asset": "usdc@arbitrum", "code": "USDC_ARBITRUM", "chain": "arbitrum", "min": "5", "max": "5000", "currency": "BRL" }
  ]
}
```

`GET /supported/offramp/corridors` is ordered by name then country, from the same cache and staleness
rule as `GET /supported/corridors` except that sell rows age out after three *sell* routes passes (`supported.sell_routes_interval_ms`, 12h by default) rather than three buy passes; `GET /supported/offramp` asks Meld live, one `corridorForCountry`
per lane in sell direction.

The sell-only codes (`USDT_SOLANA`, `USDC_SOLANA`, `USDC_ARBITRUM` in the shipped config) are
accepted wherever `direction=sell` is, and refused with `WrongAssetOrChain` on every buy path. The disclosed
deposit address is validated per chain: a Solana sell discloses a base58 32-byte address, stored and compared
exactly as given (case-sensitive), not SS58-normalised; an Arbitrum sell discloses an EVM address (`0x` plus 40
hex), stored lowercased so comparisons are case-insensitive; an Asset Hub sell discloses an SS58 address,
normalised to the Polkadot prefix. Anything
else for that code is recorded as malformed and never disclosed.

## `GET /assets`

What Meld calls each asset this deployment serves, by this service's own name for it. Behind the
caller gate like every route but `/health`. Static for the life of the process, so a client reads
it once and sends the `code` it names on `/quote`, `/session` and the `/supported*` routes, rather
than keeping its own copy of Meld's codes: when Meld renames one, the operator edits `assets` and
no client release follows.

```json
{
  "assets": [
    { "asset": "dot@assethub", "code": "DOT", "chain": "assethub", "deliverable": true },
    { "asset": "usdt@assethub", "code": "USDT_DOT", "chain": "assethub", "deliverable": true },
    { "asset": "usdc@assethub", "code": "USDC_DOT", "chain": "assethub", "deliverable": true },
    { "asset": "usdc@solana", "code": "USDC_SOLANA", "chain": "solana", "deliverable": false },
    { "asset": "usdc@arbitrum", "code": "USDC_ARBITRUM", "chain": "arbitrum", "deliverable": false }
  ]
}
```

`deliverable` is whether a buyer may receive it; the others are sold only.

## `POST /quote`

**Source-denominated**, because Meld's quote endpoint is source-only: this asks what 21.47 USD
buys, not what 20 USDC costs. A consumer thinking in destination amounts works backwards itself.

`sourceAmount` is a decimal string with at most two fraction digits (on a sell it is
`cryptoAmount` instead; see `direction` above). `rail` is optional (`meld` | `chainflip`, default
`meld`); `chainflip` refuses, having no fiat leg. **Everything else is required,
`paymentMethodType` included**: the corridor resolves per
`(country, fiat, destination, method)`, so a quote for an unoffered method is a price nobody can
pay. Omitting it is a local `MALFORMED_REQUEST`, before any upstream call.

```json
{
  "country": "US",
  "fiat": "USD",
  "destinationCurrencyCode": "USDC_DOT",
  "sourceAmount": "21.47",
  "paymentMethodType": "CREDIT_DEBIT_CARD"
}
```

`integration` is optional: `widget` (default) or `headless`. `headless` is a buy on the `meld`
rail only, and returns only the offers a buyer can pay inside the product, from the providers in
`meld.headless.providers`. Each offer is Meld's row at `meld.headless.api_version`, untouched: it
carries `integrationMode: "HEADLESS"` and the fee breakdown as a `fees` object (`items`,
`totalDeducted`, `totalInvoiced`) instead of `totalFee`, `transactionFee` and `networkFee`.
While `meld.headless.enabled` is `false` it is refused with `HEADLESS_UNAVAILABLE`, before any
upstream call.

`200 OK`, with every fee component intact, because the deposit over-estimation only closes if the
breakdown is complete:

```json
{
  "quotes": [
    {
      "serviceProvider": "TRANSAK",
      "sourceAmount": "21.47",
      "sourceCurrencyCode": "USD",
      "destinationAmount": "20",
      "destinationCurrencyCode": "USDC_DOT",
      "exchangeRate": "0.9315",
      "totalFee": "1.47",
      "transactionFee": "0.19",
      "networkFee": "0.28",
      "partnerFee": "1.00"
    }
  ],
  "requested": { "destinationCurrencyCode": "USDC_DOT", "sourceAmount": "21.47", "fiat": "USD" }
}
```

A sell is priced from the crypto and the echo says so, carrying `cryptoAmount` where a buy carries
`sourceAmount`. The key that is present is the discriminator; there is no `direction` in the echo,
because the amount already names the direction and a second statement of it could disagree with the
first.

```json
{
  "quotes": [ /* ... */ ],
  "requested": { "destinationCurrencyCode": "DOT", "cryptoAmount": "12.3456789012", "fiat": "GBP" }
}
```

**A sell's offers carry the fee breakdown in the payout fiat, deducted from the destination, not
the source.** That is inverted from a buy: a buy's `sourceAmountWithoutFees` is populated and the
fees come off what the buyer pays; a sell's is `null`, `destinationAmountWithoutFees` is populated,
and the fees come off what the seller receives (`631.88 - 12.58 = 619.30`). `exchangeRate` is
fiat-per-crypto rather than destination-per-source. The offers are forwarded exactly as the provider
sent them, so any code assuming "fees are in the same currency as `sourceAmount`" is wrong on a
sell.

**Every amount is a decimal string carrying Meld's exact digits.** Meld may send a fee as a bare
JSON number, and a double round-trip is not identity: `20.00` returns as `20`, `0.0000001` as
`1e-7`, and anything past 2^53 loses digits. Numbers in unnamed fields are stringified too, since
a proxy cannot tell which unknown field is money.

Amount bounds are not applied here. A quote is price discovery, and a buyer settling on an amount
may legitimately ask about one they then adjust; `POST /session` enforces them where the charge is
committed.

## `POST /session`

The destination, address and amount are sent **locked**. Meld locks through a `lockFields` array
on `sessionData`, not per-field `*Locked` booleans, which are silently ignored. Six fields are
sent locked: `cryptoCurrency`, `destinationCurrencyCode`, `walletAddress`, `sourceAmount`,
`sourceCurrencyCode`, `paymentMethodType`.

**The caller's address is passed on** as `sessionData.clientIpAddress`, buy and sell. Meld asks for
the end user's public address on every session, and some providers refuse one without it: Transak
answers `CLIENT_IP_ADDRESS_REQUIRED`. Only a public address is sent; a private, loopback or
link-local one (an untrusted ingress hop, or local development) is left out. It is the forwarded
client only when `server.trusted_proxy_cidrs` trusts the hop in front.

**`country` is echoed, not locked.** Meld exposes no `lockFields` entry for it, so a buyer who
changes jurisdiction inside Meld's flow is not stopped here. `pinned` records what was committed,
not necessarily what the buyer transacted under. See threat model R11.

**On a sell, the same six fields are sent and accepted — and that is all this service claims.**
The pinning above is a statement about a buy, established by probing the provider's behaviour. That
probing has **not** been repeated for a sell, and the evidence available does not substitute for it:
the provider exposes no way to read a session back, and its session endpoint accepts unknown and
meaningless fields with a `200`, so acceptance of a lock proves only that the name is spelled
correctly. What can be said is that the vocabulary is identical in both directions (there is no
seventh, sell-specific lockable field), and that on a sell the inversion puts the two terms that
most need pinning — the crypto amount and the payout method — onto `sourceAmount` and
`paymentMethodType`, which are among the six. **Whether any of them is enforced on a sell has not
been observed.** Treat `pinned` on a sell as a record of what this service committed, not as a
guarantee about what the provider's widget will allow.

```json
{
  "idempotencyKey": "<caller-prefix>-<uuid-v4>",
  "country": "US",
  "fiat": "USD",
  "destinationCurrencyCode": "USDC_DOT",
  "sourceAmount": "21.47",
  "walletAddress": "15oF4uVJwmo4TdGW7VfQxNLavjCXviqxT9S1MgbjMNHr6Sp5",
  "paymentMethodType": "CREDIT_DEBIT_CARD",
  "serviceProvider": "TRANSAK",
  "redirectUrl": "https://app.example/purchase/done"
}
```

A sell sends the same body with `direction: "sell"` and `cryptoAmount` in place of
`sourceAmount`. Its `walletAddress` is the seller's own, sent to Meld as `sessionData.walletAddress`
(Banxa refuses a sell without it, `CRYPTO_INVALID_DESTINATION_WALLET`):

```json
{
  "idempotencyKey": "<caller-prefix>-<uuid-v4>",
  "direction": "sell",
  "country": "GB",
  "fiat": "GBP",
  "destinationCurrencyCode": "DOT",
  "cryptoAmount": "12.3456789012",
  "walletAddress": "15oF4uVJwmo4TdGW7VfQxNLavjCXviqxT9S1MgbjMNHr6Sp5",
  "paymentMethodType": "PAYOUT_TO_BANK",
  "serviceProvider": "TRANSAK"
}
```

`serviceProvider` is **required**: Meld refuses an absent one exactly as it refuses a null one, so
"let Meld choose" is not offered. Pick one from `POST /quote`.

`idempotencyKey` is **8 to 200 characters**, enforced by a unique index per
`(caller, product, key)`, so a repeat replays the first session rather than opening a second, and
a retry arriving mid-open gets `409 REQUEST_IN_FLIGHT`. It must survive a page reload. It is not
what Meld is told: the upstream reference is the funding record's own id, because the caller's key
is unique only per (caller, product) while Meld's namespace is global.

`redirectUrl` is optional and checked twice, being the one caller-supplied value a browser follows
right after a card is charged: the scheme must be `https:` (checked on the parsed protocol, since
`z.url()` accepts `javascript:` and `data:`), and the **origin** must be in
`cors.allowed_origins`. Compared on the parsed origin, not as a substring, so
`https://app.example.attacker.test` and `https://app.example@attacker.test` are both refused.
Rejected as `REDIRECT_NOT_ALLOWED`, locally.

`201 Created`:

```json
{
  "sessionId": "0f2b8c1e-...",
  "fundingRequestId": "3f1a9c04-8e2b-4d77-9a10-1c5b7e0d2f43",
  "serviceProviderWidgetUrl": "https://global.transak.com/?apiKey=...",
  "widgetUrl": "https://meldcrypto.com/?sessionId=...",
  "expiresAt": 1800000000000,
  "pinned": {
    "destinationCurrencyCode": "USDC_DOT",
    "walletAddress": "15oF4uVJwmo4TdGW7VfQxNLavjCXviqxT9S1MgbjMNHr6Sp5",
    "sourceAmount": "21.47",
    "fiat": "USD",
    "country": "US"
  }
}
```

On a sell, `pinned` carries `cryptoAmount`, the seller's `walletAddress` when one was sent, and no
`sourceAmount`. **`cryptoAmount` is the term a resuming client compares against.** One seller's
address is the same across their sales, so it does not tell two sales in one corridor apart; the
amount does, and a mismatch must be treated as "this is a different sale", not a warning.

`serviceProviderWidgetUrl` is the provider's capture page, always present. `widgetUrl` is Meld's
own hosted widget for the session, present only when Meld returns one; a product embedding Meld's
UI opens that one. `expiresAt` is absent when Meld supplies none — **and on a sell it is always
absent**: a sell session carries no provider expiry at all, so the only deadline is this service's
own `worker.session_max_age_ms`, after which the row concludes without the sale having been
observed.

`fundingRequestId` is this service's durable handle, the id a caller polls `GET /funding/:id` with.
Meld's `sessionId` is kept alongside for an operator's Meld-side support conversation.

## `GET /transaction/:id`

Projects Meld's transaction onto exactly five declared fields (`id`, `status`, `sourceAmount`,
`destinationAmount`, `serviceProvider`) under a `transaction` key. `status` is Meld's own opaque
string: the vocabulary is not documented anywhere readable, so an enum would reject real values.

## `POST /api/v1/auth/challenge` and `POST /api/v1/auth/redeem`

The personhood handshake, present only in `personhood` mode. Neither route is authenticated, and
both are rate limited per address, the only key that exists before a proof. In `insecure_dev` they
do not exist, and a 404 reads as "personhood not configured" rather than "verified and refused".

`challenge` mints a fresh **56-byte blind challenge** (base64url): nonce, issued-at, and their
HMAC, so it is self-authenticating and carries its own recency. The ring proof binds to its bytes,
so a proof recorded against an earlier challenge cannot be replayed.

```json
{ "challenge": "<base64url, 56 bytes>" }
```

`redeem` exchanges that challenge plus a ring-VRF proof for an HS256 JWT:

```json
{
  "challenge": "<base64url, from /challenge>",
  "proof": "<base64url ring-VRF proof>",
  "ring": 0,
  "productId": "another-product.example"
}
```

The proof is the one `host_account_create_proof` returns for the product context
`[productId, 0]` with the 56 raw challenge bytes as the message, not their base64url text.

A stale or inauthentic challenge is rejected first. Then the ring's current `Root` commitment is
read off the People chain (`people_rpc_url`) and the proof verified against it here, never on a
client's word. A valid proof recovers the caller's contextual **alias**, which the JWT binds as
`sub`, with the product as `aud` and a TTL of `token_ttl_s`.

```json
{ "token": "eyJ...", "expiresAtMs": 1800000000000 }
```

## `POST /customer/challenge` and `POST /customer/token`

The customer key handshake, present only while `meld.headless.enabled` is `true` (otherwise 404).
Both routes need an authenticated caller, as every route but the personhood handshake does.

The customer key is an sr25519 key the product derives for the buyer. It is what makes the same
buyer the same Meld customer on a later visit. The service stores only
`blake2b-256("onramp:meld-customer-key:" || productId || publicKey)`, never the key.

`challenge` takes no body and answers `{ "challenge": "<base64url, 56 bytes>" }`. The challenge is
valid for `customer.challenge_ttl_ms`, and only for the caller it was issued to.

`token` takes the challenge and the key's signature over the bytes
`"onramp:customer-key:v1:" || challenge` (the 56 raw bytes, not their base64url text):

```json
{
  "challenge": "<base64url, from /customer/challenge>",
  "publicKey": "<base64url, 32 bytes>",
  "signature": "<base64url, 64 bytes>"
}
```

```json
{ "token": "eyJ...", "expiresAtMs": 1800000000000 }
```

The token is bound to the product and to the caller. A bad challenge, signature or token is
`401 Other{ CUSTOMER_UNAUTHORIZED }`: get a new challenge and a new token. A new personhood grant
does not help.

## `POST /customer` and `/readiness`

Present only while `meld.headless.enabled` is `true`. Each route needs an authenticated caller and
that caller's customer token in the `x-customer-token` header; without a valid token the answer is
`401 Other{ CUSTOMER_UNAUTHORIZED }`.

`POST /customer` makes sure the Meld customer of the key exists, and sends the fields given. Every
field is optional, so an empty body only registers. It answers `204`.

```json
{ "firstName": "Ada", "lastName": "Byron", "dateOfBirth": "1990-01-15", "email": "ada@example.test" }
```

These fields go to Meld and nowhere else: not to the database, the log or the audit record. The
database keeps only the fact that Meld accepted an email. Meld's own error text is dropped for the
same reason, so a rejected body is `400 Other{ CUSTOMER_REJECTED }` with no detail.

`GET /readiness` takes one quote option, with the values the quote was asked with:
`provider`, `country`, `fiat`, `sourceAmount`, `destinationCurrencyCode`, `paymentMethodType`.
It reduces Meld's checklist to one state:

```json
{ "readiness": { "state": "terms", "documents": [{ "code": "TERMS_OF_SERVICE", "url": "https://..." }], "fields": ["email"] } }
```

| `state` | Meaning | Next call |
| --- | --- | --- |
| `ready` | Nothing is open. | `POST /order` |
| `terms` | The buyer must accept `documents`. The customer also misses `fields`, to collect on the same page. | `POST /customer` when `fields` is not empty, then `POST /readiness/terms` |
| `details` | The customer misses `fields` (`firstName`, `lastName`, `dateOfBirth`, `email`). | `POST /customer` |
| `kyc` | The identity page must open. `purpose` is `verification` (the buyer verifies) or `provider-data` (the check is done; the page adds identity data a provider still misses). Can follow `waiting` a second time. | `POST /readiness/kyc` |
| `waiting` | A review is in progress. | `GET /readiness` again, later |
| `rejected` | Identity verification failed for good. `reason` is Meld's. Do not store it. | none |
| `unavailable` | A step this service cannot serve, or Meld says the customer is not eligible. | another quote option |

A step type or status this service does not know gives `unavailable`, never `ready`.

A customer with no email is asked for one before the identity check: in `fields` of `terms`, or as
`details`. Meld's checklist does not ask for it, but a provider refuses the identity share of a
customer who has none.

`POST /readiness/terms` takes `{ "provider": "BANXA", "codes": ["TERMS_OF_SERVICE"] }`: the codes
of the documents the buyer was shown. It records one receipt for each, with the time and the
buyer's public address, and answers `204`. With no public address
(see `server.trusted_proxy_cidrs`) it is refused as `400 Other{ CLIENT_ADDRESS_UNKNOWN }`.

`POST /readiness/kyc` takes `{ "provider": "BANXA" }`. Meld shares the result with that provider
only. It answers one of:

```json
{ "outcome": "page", "url": "https://...", "expiresAt": 1800000000000 }
{ "outcome": "none" }
{ "outcome": "rejected", "reason": "..." }
```

`none` means there is nothing to open: the customer is approved or in review, and `GET /readiness`
says which. The `url` is for one buyer. Do not log or store it.

A provider outside `meld.headless.providers` is `400 Other{ PROVIDER_UNAVAILABLE }`. A key with no
Meld customer yet is `400 Other{ CUSTOMER_REQUIRED }`: call `POST /customer` first.

## `POST /order`

Present only while `meld.headless.enabled` is `true`. It needs an authenticated caller and the
customer token, as `/readiness` does. It places one headless buy order for one quote option whose
readiness is `ready`.

```json
{
  "idempotencyKey": "9b2f6c1e-7a40-4c1d-9c55-0d6f5f1f7a10",
  "provider": "BANXA",
  "country": "DE",
  "fiat": "EUR",
  "sourceAmount": "50",
  "destinationCurrencyCode": "DOT",
  "paymentMethodType": "SEPA",
  "walletAddress": "15oF4uVJwmo4TdGW7VfQxNLavjCXviqxT9S1MgbjMNHr6Sp5"
}
```

The answer names the funding request and one way to pay:

```json
{ "fundingRequestId": "...", "surface": "card", "checkout": { "...": "Meld's order, for its SDK" } }
{ "fundingRequestId": "...", "surface": "bank", "instructions": { "iban": "..." }, "expiresAt": 1800000000000 }
```

`checkout` holds a short-lived payment credential. Give it to Meld's SDK and nothing else: do not
log or store it. This service does not store it either. `instructions` is the provider's account,
stored with the funding request until `expiresAt`.

The funding request id is the order's reference and idempotency key at Meld, so one
`idempotencyKey` gives at most one order. The order is stored before it is answered.

| Meld's answer | Funding request | Answer |
| --- | --- | --- |
| An order | `session_opened` | `200` |
| A refusal | `refused`, key released | The refusal. Free: nothing was charged. |
| Timeout, `425`, `5xx`, an unknown answer | stays `created` | `503 ProviderTimeout`. Repeat with the **same** key. |

Repeat a call with the same key and the same body:

| Funding request | Answer |
| --- | --- |
| `created` | The order call is sent again under the same reference. |
| `session_opened`, bank | The stored `instructions`. After `expiresAt`: `409 REQUEST_SURFACE_EXPIRED`. |
| `session_opened`, card | A new `checkout` for the same order. If Meld gives none: `409 REQUEST_SURFACE_EXPIRED`. |
| `transaction_seen` | `409 REQUEST_SURFACE_EXPIRED`. Poll `GET /funding/:id`. |
| Final | The same answers as `POST /session` gives for a final request. |

The same key with another body, or a key first used by `POST /session`, is
`409 IDEMPOTENCY_KEY_REUSED`. Never use a new key for a request that got `503` or
`REQUEST_SURFACE_EXPIRED`: a payment can still arrive for the first one.

A buyer who still has an open readiness step gets `400 Other{ CUSTOMER_NOT_READY }`: read
`GET /readiness` again. A method that is not a card or a bank transfer is
`400 Other{ PAYMENT_METHOD_UNSUPPORTED }`.

## `POST /funding/:id/cancel`

**Cancelling withdraws the payment surface without concluding the request.** `cancelled_at` is a
column, not a ninth state, and that matters: a terminal row leaves the worker's scan, so a
transfer sent moments before the cancel would never be observed. The status is untouched, the
worker keeps watching, and a cancelled request can still reach `settled`.

Refused as `REQUEST_NOT_CANCELLABLE` in three cases, and the message says which:

- **A deposit address has been disclosed.** The sell analogue of "money in flight" is the seller
  broadcasting on-chain, which this service cannot see and does not cause; once a seller has been
  shown where to send, they may already be sending, and cancelling would be exactly the lie the
  next case exists to prevent, from the other side of the same address. Checked directly against
  whether an address exists, not against `status`, because the status at which Meld first
  discloses one on a sell is unverified.
- The request is `transaction_seen`, because a buyer whose money is in flight must not be told it
  is cancelled. On a sell the provider's order is open by then, and a provider that runs its own
  widget may already have shown the seller where to send, before any address reaches this
  service; the message says the provider has opened its order. A caller that holds the funds
  itself can simply not send them, and the order runs out at the provider.
- The request has already concluded, because there is nothing left to withdraw.

404 for an unknown id and for another caller's alike, so it is not an existence oracle.
Idempotent: a second cancel returns the row with the original timestamp. Both outcomes are
audited, as `session.cancelled` and `session.cancel_refused`, the latter carrying the status that
refused it.

## `GET /funding` and `GET /funding/:id`

The funding surface, so a caller can show open and past funding after the page that started them is
closed. `GET /funding` returns the caller's requests newest first; `GET /funding/:id` returns one.
Both are scoped by the caller's alias, and `GET /funding/:id` answers **404** for an unknown id and
for another caller's alike.

`GET /funding/:id` answers `{ "funding": ... }` and `GET /funding` answers
`{ "fundingRequests": [ ... ] }`. The object in both:

```json
{
  "id": "3f1a9c04-8e2b-4d77-9a10-1c5b7e0d2f43",
  "rail": "meld",
  "direction": "buy",
  "status": "transaction_seen",
  "providerStatus": "PENDING",
  "destinationCurrencyCode": "USDC_DOT",
  "walletAddress": "15oF4u...",
  "sourceAmount": "21.47",
  "fiat": "USD",
  "createdAt": 1800000000000,
  "updatedAt": 1800000000100,
  "history": [
    { "status": "session_opened", "at": 1800000000000 },
    { "status": "transaction_seen", "at": 1800000000100 }
  ]
}
```

`direction` is always present. On a sell row, `walletAddress` is the seller's own (absent when none
was sent), `sourceAmount` is absent, and
`cryptoAmount` carries the committed crypto at full precision; see `direction` above for why that
echo is load-bearing rather than informational. A sell moves through the **same** eight states a
buy does: the direction is a term of the request, not a stage of its life.

On a sell whose provider has disclosed a deposit address, the object also carries:

```json
"deposit": {
  "address": "1CounterpartyDepositAddressXXXXXXXXXXXXXXXXX",
  "amount": "12.3456789012",
  "currency": "DOT",
  "observedAt": 1800000000200
}
```

`memo` joins the four above only for an asset that needs one; no asset this service delivers has
been observed to. **All four of `address`, `amount`, `currency` and `observedAt` are sent together
or not at all** -- a half-disclosure (an address with no amount, say) is worse than none, because it
looks complete. `amount` and `currency` are the provider's own, read off its transaction; compare
them with the terms you agreed to before sending. They are frozen with the address once shown.
`observedAt` is when this service first read the deposit. And `deposit` is gated exactly as the
settlement
surface below it is: only while the request is non-terminal, the rail's expiry has not passed, and
the caller has not cancelled, and additionally never once the provider has changed it (see "The
deposit is written once" above). Handing a seller a deposit address for a concluded or
cancelled request is an invitation to an unrecoverable on-chain send to a place nobody is watching
for it any more.

When the deposit is withheld because the provider named a different address, or restated the
amount or asset, after the deposit it disclosed, the object carries `depositConflictAt` (epoch ms)
instead: the sale cannot be paid as disclosed. A caller that has not sent should end it rather than
wait; one that has sent should treat the sale as changed after it paid.

`status` is this service's lifecycle, not Meld's: `created` -> `session_opened` ->
`transaction_seen` -> `settled` / `failed`, plus `expired` (the rail answered and no payment
existed), `unobserved` (the rail stopped being askable) and `refused` (declined locally, or read
and definitively rejected by a rail; the `reason` column tells those apart).

**`expired` and `unobserved` are not the same claim.** The first is about the buyer: the rail was
asked and answered, nothing was there. The second is about this service: the lookup stopped
working, so whether the buyer paid is unknown. Only an answering rail produces `expired`.

`providerStatus` is the rail's own status string, absent until the rail has reported one. It is
there for distinctions `status` drops, such as a Meld `REFUNDED` against a plain failure. It is the
status as of the last state change rather than a live value, because the rail's status is persisted
only on a transition, so do not read it as the provider's current state. Its vocabulary belongs to
the rail and is not part of this contract.

`cancelledAt` is present only on a withdrawn request, and is how a resumed client tells "still
waiting for your payment" from "you cancelled this". It is not a status: a cancelled request whose
status is still live is not a contradiction.

`surface` says how the request is paid: `widget` (`POST /session`), `card` or `bank`
(`POST /order`).

| Field | Present |
| --- | --- |
| `paymentInstructions` | A `bank` request, while it is `session_opened`, `expiresAt` has not passed and the caller has not cancelled. The same object `POST /order` gave. |
| `paymentReference` | A `bank` request whose details name a `reference`. It stays after the request ends, so a transfer sent late can be traced with the provider. |
| `expiresAt` | For a `bank` request, the time to pay by. |

Once a transfer is seen, the bank details go: a second transfer to them would be a second
payment. A `card` request carries neither field. Its checkout is never stored; repeat
`POST /order` with the same key to get it again.

The settlement surface (`serviceProviderWidgetUrl`, `widgetUrl`, `expiresAt`) is carried only while
the request is non-terminal, the rail's expiry has not passed, and the caller has not cancelled, so
a buyer who closed the tab can be sent back. A dead capture page would invite a second payment. No
Meld session or transaction id is carried: those are internal join keys.

## Durable funding

`POST /session` writes a row to Postgres (CloudSQL; the schema is versioned and migrated under an
advisory lock, so two booting replicas cannot race it) and the funding reads read it back. The row
is reserved **before** the rail is called, so the unique index arbitrates the idempotency key
rather than a check-then-act race. An in-process worker advances the lifecycle.

Two bounds keep that loop from becoming a standing cost:

- A reservation the rail never answered ages out as `unobserved` **and keeps the caller's key**.
  The row predates the rail call, so it may already have an open settlement surface; freeing the
  key would let a retry open a second one. The retry meets `REQUEST_OUTCOME_UNKNOWN`.
- A `transaction_seen` request stops being polled once its observation window passes. Meld's
  status vocabulary is undocumented, so anything unrecognised maps back to `transaction_seen`, and
  without a bound a transaction stuck on `PENDING` would be re-fetched every tick for ever. It
  concludes as `unobserved`, not `expired`, because a payment was seen.

Three consecutive per-record failures end a tick, because a fault repeating across unrelated rows
is the rail or the query, not the row.

### Headless orders

The worker finds the transaction of a `POST /order` request by its Meld order id
(`/payments/transactions?orderIds=`). It runs while `meld.headless.enabled` is `false` too, so an
order placed before the switch is still watched.

| Surface | Meld says | Funding request |
| --- | --- | --- |
| `bank` | `PENDING`, before a transfer was seen | stays `session_opened`: Meld opens the transaction with the order, so this is not a payment |
| `bank` | `CANCELLED`, before a transfer was seen | `expired`: Meld closed an order nobody paid |
| `bank` | any other status | `transaction_seen`, then as a widget buy |
| `card` | any transaction | `transaction_seen`, then as a widget buy |
| any | no payment at the end of `worker.session_max_age_ms` | `expired` |

A row that names another order or another reference, or a second row for one order, is not
used: the lookup fails and the request ends as `unobserved` if that does not change.

## Errors

Every failure returns the same body, and only ever an enumerated outcome:

```json
{ "error": { "tag": "BelowMinimum" }, "request_id": "9f1c..." }
```

Tags are a subset of the host's [`FundingFailure`][funding], so a client classifies them without
holding any part of the operator's configuration. No rule text, jurisdiction logic or upstream
payload crosses to a client; operator detail goes to the log under the same `request_id`. One
deliberate exception: a `BelowMinimum` / `AboveMaximum` refusal carries the effective bound as
`value: { amount, currency }`, because a buyer who cannot see the minimum cannot act on it.

| Status | Tag | Meaning |
| --- | --- | --- |
| 400 | `WrongAssetOrChain` | A code `assets` does not name (including one Meld has since renamed), or a sell-only code on a buy. |
| 400 | `Other{ REDIRECT_NOT_ALLOWED }` | The redirect target's origin is not in `cors.allowed_origins`. |
| 409 | `Other{ IDEMPOTENCY_KEY_REUSED }` | The idempotency key was first used for a different request. Mint a new key. |
| 409 | `Other{ REQUEST_SURFACE_EXPIRED }` | The rail's payment page for that request has closed, but the request has **not** concluded: a transfer may still be in flight, and the worker is still watching. Do **not** start another: poll `GET /funding/:id` and act on the conclusion when it arrives. Cleared by the worker concluding the row, so a stopped worker leaves a caller on this code indefinitely. |
| 409 | `Other{ REQUEST_CANCELLED }` | The key belongs to a request the caller withdrew. Nothing was paid and starting again is safe, with a new key. A transfer already in flight when it was cancelled can still settle against the old request, so this is not a promise that nothing will arrive. |
| 409 | `Other{ REQUEST_NOT_CANCELLABLE }` | `POST /funding/:id/cancel` on a request that cannot be withdrawn: a deposit address has already been disclosed to the seller, a payment is already on its way for it, or it has already concluded. |
| 409 | `Other{ REQUEST_CONCLUDED }` | The key belongs to a request that ended as `expired` or `failed`. On a buy the rail answered and nothing was paid; start a new one with a new key. On a sell, `failed` can follow a deposit the seller already sent (the provider failed or refunded the payout), so this is not a promise that nothing left the seller: read the request before opening another sale for the same funds. (`refused` shares this code but never reaches the path: a refused row holds no key.) |
| 409 | `Other{ REQUEST_ALREADY_SETTLED }` | The key belongs to a request the buyer **already paid**. Do not start another for it. Split out of `REQUEST_CONCLUDED` because a client cannot act on one code for both: told "start a new one" after a settled purchase, it opens a second payable surface for money already taken. |
| 409 | `Other{ REQUEST_OUTCOME_UNKNOWN }` | The key belongs to a request that concluded as `unobserved`: we stopped being able to ask the rail and never learned whether the buyer paid. Distinct from **both** other 409 conclusions: `REQUEST_CONCLUDED` says it finished and nothing was paid, `REQUEST_ALREADY_SETTLED` says it finished and *was* paid, this one says nobody knows which. Starting a new request means accepting the risk of paying twice. |
| 400 | `RegionUnavailable` | A real destination this deployment has not configured, or a sell of a code that is not one of `supported.offramp_lanes`. |
| 400 | `BelowMinimum` / `AboveMaximum` | On a **buy**, outside the effective fiat bounds (Meld's live corridor bound, tightened by a `limits` row when one names that pair), carrying `value: { amount, currency }` in fiat. On a **sell**, the provider's own crypto-denominated bound, refused upstream and carrying **no** `value`; see `direction` above for why a crypto threshold is not put on the wire. |
| 400 | `Other{ CORRIDOR_UNAVAILABLE }` | A configured `limits` row does not overlap the live corridor bound, so this deployment cannot serve the corridor within its own limits. Refused rather than widened to the upstream bound. |
| 400 | `Other{ INVALID_ADDRESS }` | Address failed to decode, or is not a 32-byte account. |
| 400 | `Other{ CURRENCY_UNSUPPORTED }` | No provider routes this `(country, fiat, destination)` in the requested `direction` (buy or sell). Checked locally against the live corridor, before any provider call. |
| 400 | `Other{ PAYMENT_METHOD_UNSUPPORTED }` | The live corridor for this `(country, fiat, destination, direction)` does not offer the requested `paymentMethodType`. Ask `GET /supported` for the ones it does. Not retryable as sent. |
| 400 | `Other{ MALFORMED_REQUEST }` | Body did not parse, named an unexpected field, or a field failed its bounds. **Which field is in the log against this `request_id`, never in the body**, so an integrator debugging a 400 needs the server's log line and not just the response. |
| 401 | `Other{ UNAUTHORIZED }` | Caller not verified. |
| 400 | `Other{ CUSTOMER_REJECTED }` | Meld did not accept a customer, terms or verification request. The cause is not carried, because Meld's text can repeat the buyer's data. |
| 400 | `Other{ CLIENT_ADDRESS_UNKNOWN }` | `POST /readiness/terms` could not see the buyer's public address, which a receipt needs. |
| 400 | `Other{ CUSTOMER_REQUIRED }` | The customer key has no Meld customer yet. Call `POST /customer`. |
| 400 | `Other{ CUSTOMER_NOT_READY }` | `POST /order` was refused because a readiness step is open. Read `GET /readiness` again. Free: the key is released. |
| 401 | `Other{ CUSTOMER_UNAUTHORIZED }` | The customer key handshake failed, or the customer token is not valid for this caller. Run the handshake again. |
| 400 | `RouteWithdrawn` | The operator has disabled session creation. |
| 400 | `Other{ UNKNOWN_RAIL }` | A rail this build knows but this deployment has not wired. |
| 400 | `Other{ AMOUNT_REJECTED }` | A provider turned the amount down without naming a bound (Meld's `INVALID_AMOUNT`). Not retryable as sent; the remedy is a different amount. Unlike `BelowMinimum`/`AboveMaximum`, there is no `value` to show. |
| 400 | `Other{ PROVIDER_UNAVAILABLE }` | The session names a provider `provider_exclusions` rules out for its asset, method, direction or country. Checked locally, before any provider call. Not retryable as sent; quote again and pick another offer. |
| 400 | `Other{ PROVIDER_REJECTED }` | Meld understood the request and declined it, for a reason not enumerated above. Not retryable. |
| 400 | `Other{ DIRECTION_UNSUPPORTED }` | The named rail does not serve that direction. `chainflip` refuses `direction: "sell"` permanently, having no fiat leg to pay a seller from; `meld` serves both. Not retryable; the remedy is a different rail or a different direction, never the same request again. |
| 400 | `Other{ RAIL_REFUSED }` | The Chainflip rail refuses **session creation**: it swaps on-chain assets and has no fiat leg. Not retryable. (Its quote leg answers `422 NoQuotesAvailable`.) |
| 409 | `Other{ REQUEST_IN_FLIGHT }` | Another request is already opening a session, or storing an order, under this idempotency key. Well-formed; retry shortly. |
| 404 | `Other{ NOT_FOUND }` | No such route, or no such funding request *for this caller*. |
| 422 | `NoQuotesAvailable` | Meld served the corridor but had no offers, no provider priced the quote, or the rail cannot quote at all. |
| 429 | `Other{ RATE_LIMITED }` | Past the ceiling for this person, or for this address when no person is proven. `retry-after` says when. |
| 500 | `Other{ INTERNAL }` | An unhandled failure. The detail is in the log against this `request_id`; the body never carries it. |
| 503 | `ProviderTimeout` | Meld did not answer, or the People chain did not answer a `/redeem`, or answered with a non-400 error status other than a quote no provider priced. |

Every `409` refuses because a request already exists, and each carries that request's id as
`fundingRequestId` inside `Other`'s value. It turns "do not start another" into something the
caller can follow. Minting a fresh key instead is the one response that opens a second settlement
surface.

### Unknown `Other` codes must halt, never retry

Part of the contract, not advice. The `code` inside `Other` is an open string that will grow:
`REQUEST_ALREADY_SETTLED` was split out of `REQUEST_CONCLUDED` precisely because one code could
not carry two opposite instructions. A client treating an unrecognised code as "start a new one"
re-introduces that defect on the next split, and on a `409` the defect is a second payable surface
for money already taken.

```
if (code === 'REQUEST_CONCLUDED') startNewIntent();   // the only code that authorises a retry
else                              surfaceToBuyer();   // everything else, known or not
```

A Meld **5xx** becomes `503 ProviderTimeout` rather than a 500: a buyer cannot act on "the
operator's key is wrong". A Meld **400** stays a 4xx, because Meld understood the request and
declined it, and retrying cannot fix that.

[funding]: https://github.com/paritytech/host-rust-core/pull/339
