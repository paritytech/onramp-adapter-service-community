# Configuration

Every key the service reads, what it does, and what happens without it.
See [README.md](../README.md) for what the service is and how to run it.


JSON, validated in full at startup. **The whole schema is strict at every level** and there are
no defaults for anything that decides safety: a service that boots with a plausible default is
a service that runs in production with a development posture. See
[`config.example.json`](../config.example.json).

| Field | Notes |
| --- | --- |
| `environment` | `development` \| `sandbox` \| `production`. Makes dangerous combinations detectable. |
| `server.port` / `.host` | `host` defaults to `0.0.0.0`. |
| `server.log_level` | `silent` ... `debug`, default `info`. `silent` for tests, or when shipping logs elsewhere. |
| `server.request_timeout_ms` | Ceiling on a whole request, not just the upstream hop. Default 20000. |
| `server.trusted_proxy_cidrs` | Which peers may set `X-Forwarded-For`, as CIDRs or bare addresses. Empty by default, which reads no forwarded header and buckets every caller on the socket address. Decides whether the address-keyed rate limit (the handshake routes, and any caller with no proven person behind them) is per caller or per service. Also decides which address a session passes to the provider as the buyer's (`sessionData.clientIpAddress`): unset, it is the ingress's private address and is left out, so providers that require it (Transak) refuse every session. Replaced `trusted_proxy_hops`: a hop count cannot validate the immediate peer, so on its own it trusted whoever connected. See below. |
| `meld.base_url` | Travels in the same object as the key reference, so a sandbox key cannot be paired with the production endpoint by editing one field. |
| `meld.api_key` | `{ "mode": "file", "path": ... }` or `{ "mode": "env", "var": ... }`. |
| `meld.api_version` | Sent as `Meld-Version` on every call. Required; Meld pins behaviour to it. |
| `meld.timeout_ms` | 500 to 30000, default 8000. |
| `meld.discovery_scope` | `account` (default) reads the corridor catalog with the key, so only providers this account has enabled appear. `global` reads it unkeyed and is correct only where the account has every provider enabled: a mismatch advertises corridors the quote will then refuse. |
| `meld.countries_cache_ttl_ms` | How long the country catalog (`supported/countries`) stays fresh. 60000 to 604800000, default 21600000 (6h). Meld's caching guide calls this endpoint rarely-changing and permits up to a week; the default stays under `supported.catalog_interval_ms` so the refresh pass is never served its own cached copy. |
| `meld.defaults_cache_ttl_ms` | How long a country's default fiat (`defaults/{country}`) stays fresh. 60000 to 604800000, default 21600000 (6h). Same reasoning as the country catalog. Previously uncached entirely, which cost a Meld call on every `GET /supported` and on every country of every refresh pass. |
| `meld.routes_cache_ttl_ms` | How long a discovered corridor (`supported/routes`) stays fresh. 60000 to 86400000, default 900000 (15m). Short because this is the endpoint carrying the amount limits, and it is the one that gates a charge. Must stay under `supported.routes_interval_ms`. |
| `meld.boot_probe` | The quote requested at boot to prove the key and the endpoint. Operator-supplied, because it has to be a request Meld will actually accept; `asset` must be one this service delivers to a buyer, and is sent under the code `assets` names it by. The same corridor (country, fiat, amount, method) carries the per-code check below. |
| `meld.headless.enabled` | Turns on headless buy, default `false`. When `true`, `meld.headless.providers` and the `customer` block are required. |
| `meld.headless.api_version` | The `Meld-Version` sent on headless calls, default `2026-11-01`. An earlier date is refused: Meld answers it with widget quotes and has no customer checklist. |
| `meld.headless.providers[]` | Meld provider codes (`BANXA`) whose checkout the client can present, default `[]`. Headless quotes from any other provider are dropped. |
| `customer.token_key` | A `secretSource` for the key that signs customer challenges and tokens. Separate from `auth.personhood.jwt_key`. |
| `customer.challenge_ttl_ms` | How long a customer challenge stays acceptable. 1000 to 300000, default 60000. |
| `customer.token_ttl_s` | How long a customer token is valid. 30 to 3600, default 900. |
| `assets` | **Required, no default.** What Meld calls each asset, by this service's own name for it: `{ "dot@assethub": "DOT", "usdt@assethub": "USDT_DOT", "usdc@assethub": "USDC_DOT", "usdc@arbitrum": "USDC_ARBITRUM", "usdc@solana": "USDC_SOLANA", "usdt@solana": "USDT_SOLANA" }`. The only place a Meld code is written: `limits`, `meld.boot_probe` and `supported.offramp_lanes` name assets, so a Meld rename (as `DOT_ASSETHUB` became `DOT`) is one edit here and no release. The asset ids are fixed in `src/meld/catalog.ts`; an unknown id, a code that is not uppercase letters, digits and `_`, and one code for two assets are refused. An asset left out is not served. At boot every listed code is quoted in the boot probe corridor and the process refuses to start if Meld answers `400 INVALID_QUERY_PARAMETER` (an unknown code) or prices a different code; any other answer (no offers, `400 NO_VALID_QUOTES`, a 429 or a 5xx) or Meld unreachable only warns, so a Meld incident cannot keep a restart from coming back up. `GET /assets` serves the table to clients. |
| `auth.mode` | `personhood` \| `insecure_dev`. **Required, no default.** `personhood` verifies a ring-VRF proof on chain before spending the key; `insecure_dev` trusts a dev header and is refused anywhere but `development`. It gives every caller of a product the same alias, so funding rows and idempotency keys are shared between them. |
| `auth.personhood.jwt_key` | Where the JWT signing key is read from: a second `Secret`, redacted like the Meld key. Required when `mode` is `personhood`, and **at least 32 bytes**: `openssl rand -base64 32`. |
| `auth.personhood.people_rpc_url` | The People-chain RPC the register gate reads the ring commitment from. **Must be `wss` outside `development`**: this is the root of trust for personhood, and over plaintext an on-path attacker can serve a ring commitment they generated themselves. |
| `auth.personhood.collections` | The People collections a proof may open against, tried in order. Each is `{ identifier, ring_exponent }`. A **list** because personhood is not one population: full persons (`pop:polkadot.network/people`) and lite persons (`pop:polkadot.network/people-lite`) live in different collections, and pinning one silently refuses everyone in the other. The exponent rides with the collection because it is the ring domain, a property of the collection rather than of the deployment. The real ids are ASCII names **space-padded to 32 bytes**; do not trim the trailing `0x20`. |
| `auth.personhood.challenge_ttl_ms` | How long a challenge stays acceptable; the freshness that stops replay. 1000 to 300000. |
| `auth.personhood.token_ttl_s` | How long a redeemed session JWT is valid; the client keeps it this long. 30 to 86400. |
| `limits[]` | Per `(asset, currency)`: `asset` (a deliverable asset named in `assets`, e.g. `dot@assethub`), `min`, `max`, `currency`. The Meld code the row applies to is the one `assets` names. **Optional, and no longer what decides whether a pair is buyable**: live discovery is. A row *tightens* Meld's live bound for the pair it names, so this is where a business ceiling stricter than Meld's goes; a pair with no row stays buyable at Meld's own bounds, and a row that does not overlap the live bound is refused rather than reconciled. It is also the fallback allow-list if the catalog is unreachable, where it does behave like the old hard gate; left empty, that window fails closed. A destination may appear more than once (a card buyer pays USD, a SEPA buyer EUR), but a repeated pair is refused rather than silently resolved. |
| `provider_exclusions[]` | Provider offers this deployment never serves, default `[]`. Each rule is `{ provider, assets?, payment_methods?, directions?, countries?, reason }`: `provider` is Meld's provider code (`BANXA`), `assets` are asset ids named in `assets`, `payment_methods` are Meld method names (`CREDIT_DEBIT_CARD`), `directions` are `buy` and/or `sell`, `countries` are ISO 3166-1 alpha-2 codes, and `reason` says why. A rule matches an offer when every list it gives contains the offer's value; a list left out matches anything, and a given list may not be empty. A matched provider is left out of discovered and stored corridors, so a method's limits are those of the providers left, a method with none left is not offered, and the provider is not probed. Its offers are dropped from `POST /quote`, and a session naming it is refused `PROVIDER_UNAVAILABLE`. For a provider Meld lists but cannot serve on this account, or one a client cannot present. |
| `allowed_products[]` | Product ids permitted to spend the key. Empty means closed, not open. |
| `cors.allowed_origins[]` | Browser origins permitted to call, **and** the allowlist a caller's `redirectUrl` must match. Never a wildcard. Empty disables browser access and refuses every redirect. Accepts `polkadot://...` and the literal `null` for the app running inside the Polkadot host; see the warning below before putting `null` in a production list. |
| `rate_limit.per_person_max` | Requests per window for one proven person, who gets a bucket of their own. Default 120. |
| `rate_limit.per_address_max` | Requests per window per address, shared by everyone with no proven person behind them: the handshake routes, `insecure_dev`, and failed authentication. Default 30. |
| (CORS preflights) | Counted per address in a counter of their own, so they never spend a real request's allowance, and held to the larger of `per_person_max` and `per_address_max`: a preflight is never proven, so a lower ceiling would refuse one before a proven caller's own requests run out. |
| `rate_limit.window_seconds` | The window both allowances are counted over. Default 60. A config carrying the retired `rate_limit.max` is refused at boot rather than reinterpreted. |
| `store.host` / `store.port` | The Postgres endpoint. `127.0.0.1` is the Cloud SQL Auth Proxy sidecar; a private IP reaches the instance directly. Port defaults to 5432. |
| `store.database` / `store.user` | **Required, no defaults**: a funding history that silently never persists is worse than a boot failure. |
| `store.password` | A `secretSource`, like the Meld key and the JWT key: `mode: file` outside development, where `mode: env` is refused. |
| `store.ssl` | Default `true`. Refused as `false` outside development **unless `store.host` is loopback**: the Auth Proxy terminates TLS itself and speaks plaintext over a hop that never leaves the pod. |
| `store.schema` | Optional Postgres schema; a bare identifier. Omitted means `public`. |
| `store.pool_max` | Connections per replica, default 10. This process serves HTTP *and* runs the worker against one pool, so a pool the worker can saturate starves request handlers. |
| `store.statement_timeout_ms` / `store.connection_timeout_ms` | Defaults 10000 and 5000. **Not exposed by the chart**: neither appears in `helm/values.yaml` or the rendered ConfigMap, so every deployment gets the code default. The migration clears the statement timeout for its own connection; a real `ALTER TABLE` outlasts it. |
| `worker.interval_ms` | How often the settlement worker ticks. 1000 to 300000, default 15000. |
| `worker.refusal_retention_days` | How long a locally refused row is kept before the worker deletes it. 1 to 3650, default 90. Only refusals: every other terminal state records something that reached a payment rail, and a buyer's purchase history is not expired. |
| `worker.enabled` | Runs the settlement worker. It is also not started when no rail can observe a transaction, whatever this says. |
| `supported.enabled` | Runs the background job that fills the `supported_corridors` table behind `GET /supported/corridors`. Off means that endpoint serves `[]` and clients fall back to per-country `GET /supported`. |
| `supported.catalog_interval_ms` | How often the catalog pass re-reads the country list and each country's default fiat. 60000 to 604800000, default 86400000 (24h). Also runs once at startup, before the first routes pass, so the routes pass always has a catalog to walk. |
| `supported.routes_interval_ms` | How often the routes pass re-reads every catalogued corridor's methods and limits. 60000 to 86400000, default 7200000 (2h). One Meld call per country per pass, the fiat already being known from the catalog. Three consecutive missed passes retire a corridor from `GET /supported/corridors`, unless no row for that crypto is fresh, when the last catalog written is served rather than none for up to a day past that window. Each pass walks one buy job per deliverable asset in `assets`, so every one added is another Meld call per country. A job whose pass writes nothing is retried on its own after a minute, then two, four and so on, until the wait reaches this interval. |
| `supported.sell_routes_interval_ms` | How often the routes pass re-reads sell corridors (every sell refresh job, including each offramp lane). 60000 to 604800000, default 43200000 (12h). Buy jobs keep `supported.routes_interval_ms`. Sell rows are retired from `GET /supported/offramp*` and `GET /supported/corridors?direction=sell` after three missed passes (3 x this value). `meld.routes_cache_ttl_ms` must stay under it. |
| `supported.offramp_lanes` | Ordered array of `{ "asset": string }` (strict, at least one), default `[{"asset": "dot@assethub"}]`; the code comes from `assets` and the chain from the asset. The sell lanes behind `GET /supported/offramp*`; where several lanes offer a payout method, the method lists every one of them in this order, each with its own limits. Each `asset` must be a known asset named in `assets`, delivered or sell-only (`usdt@solana`, `usdc@solana`, `usdc@arbitrum`), and lanes must be unique. Every lane gets a sell corridor refresh job, alongside the fixed `dot@assethub` buy and sell jobs. A sell quote or session for a code not listed is refused `RegionUnavailable`, so this list is the switch for which off-ramp routes exist: leave the Chainflip swap lanes (`usdc@arbitrum`, `usdc@solana`) out and only the direct Asset Hub sales are offered. The chart's `values.yaml` lists the direct lanes `usdt@assethub` and `dot@assethub`, with `usdc@arbitrum` and `usdc@solana` commented out; `config.example.json` lists all four. Deposit addresses are validated per chain: base58 32-byte keys on Solana, `0x` plus 40 hex (stored lowercased) on Arbitrum, SS58 normalised to the Polkadot prefix on Asset Hub, and for a code the config no longer names (every retired code was Asset Hub's). |
| `health.enabled` | Runs the provider probes behind the `provider_health` table, default `true`. Not started while `supported.enabled` is `false`: the probes are chosen from the stored corridors. |
| `health.interval_ms` | The least time between two probes of one group, 60000 to 86400000, default 600000 (10m). A group is a provider, direction and method category (`card`, `bank`, `wallet`, `other`). Probing it sends a quote, pinned to that provider, to one of two countries picked at random among those the stored corridors list it in for that category, with different fiat currencies, and to the other only when the first gives no offer. The probe fails when both countries answer without that provider's offer; a failed probe is repeated at the next quote, and `health.failures_to_down` failed probes in a row mark the provider down for that direction and category. One offer marks it up again. Answers that blame the request, the key or Meld's capacity leave the state as it was, though a failure waiting to be repeated is then confirmed afresh. Each result expires after three times the time between two probes of its group; a provider whose down result expired is served again. The group probed longest ago goes next, so every group gets its turn; a restart counts the stored health as the last probe. Every country where a provider is down is probed the same way, unless the provider is down everywhere. A live quote that lacks a listed provider's offer queues a check ahead of the groups, first everywhere and then in that country, each at most once per interval. |
| `health.failures_to_down` | Failed probes in a row that mark a provider down. 1 to 10, default 2. Not exposed by the chart. |
| `health.throttle_pause_ms` | How long probing stops after Meld throttles a probe (a `429`, or a `503` without a Meld error body). Stored provider health that has not expired is kept valid for the length of the pause, so a provider found down stays hidden through it. 60000 to 86400000, default 900000 (15m). Not exposed by the chart. |
| `health.max_probes_per_hour` | The probe rate: quotes are sent one at a time, never two closer than an hour divided by this (30s at the default), and they share the API key's rate limit with buyers. When the groups could need more quotes than this rate allows in `health.interval_ms`, counting two for each, each group is probed less often, and an info line says how often at most. Checks triggered by live quotes spend at most half of the quotes in any hour. 1 to 10000, default 120. |
| `health.sell_amounts` | Array of `{ "asset": string, "amount": string }`, default `[]`. The crypto a sell probe commits for that asset, as a plain decimal above zero. Each `asset` must be named in `assets`, once. A sell corridor for an asset without an amount is not probed. |
| `worker.session_max_age_ms` | How long to keep watching a request for a payment. A **floor**, not a fallback: a longer rail expiry extends this window and a shorter one is ignored, because a rail's expiry says when its capture page closes, which is not evidence about payment. 60000 ms to 30 days, default 72h. |
| `session_creation_enabled` | Kill switch: stops session creation without a deploy. Leaves reads and the settlement worker running. |

> **`null` in `allowed_origins` is close to "any origin". Keep it out of production unless you
> have checked the two conditions below.**
>
> The opaque origin is sent by any sandboxed iframe and any `data:` URL, so any site can produce
> it. It is on the accepted list because the app runs inside the Polkadot host, which presents
> either `polkadot://...` or, sandboxed, `null`. Without it the one caller this service exists
> to serve cannot clear preflight.
>
> It is safe here for two reasons, and both are gates rather than intentions. This service sets no
> CORS `credentials` and uses no cookies, so a `null`-origin page cannot ride a session it does not
> have (`server.ts`, asserted by `server.test.ts` and `server-personhood.test.ts`). And every route
> that spends or reads a caller sits behind the personhood gate, so the JWT must be presented in an
> `Authorization` header the attacking page cannot forge. What a `null` origin can reach is the
> unauthenticated set (`/health`, the challenge mint, and `/meld/return`), none of which discloses
> anything.
>
> Adding `credentials` while `null` is listed turns this into a cross-origin read of authenticated
> responses. Two tests fail if anyone tries; do not delete them to make the change pass.

Startup refuses to boot on any of these, and reports every problem at once, because an operator
fixing one error per restart stops reading the errors:

- `auth.mode: "insecure_dev"` when `environment` is anything but `development`;
- a secret with `"mode": "env"` when `environment` is anything but `development`: an
  environment variable is readable from the process table and echoed by a pod spec, which is
  what the file mount exists to avoid;
- `auth.mode: "personhood"` with no `auth.personhood` block, because the mode that claims to
  verify a caller must have the verifier;
- an `auth.personhood.jwt_key` shorter than 32 bytes, an empty `collections` list, a collection
  `identifier` that is not 32 bytes of hex, a duplicate identifier, or a `ring_exponent` outside
  `9 | 10 | 14`;
- `auth.personhood.people_rpc_url` that is not `wss` outside `development`: over plaintext an
  on-path attacker serves a ring commitment they generated themselves, and the personhood gate
  verifies against it;
- a `meld.base_url` whose host is not this environment's pinned Meld host, or that is not https,
  or that carries userinfo (`https://api.meld.io@attacker.example`) or a path;
- a `meld.boot_probe.asset` that is not a deliverable asset, so the probe would report
  "credentials accepted" for a corridor this deployment does not serve;
- a missing `assets` block, an unknown asset id in it, a malformed code, one code for two assets,
  or a `limits`, `meld.boot_probe` or `supported.offramp_lanes` entry naming an asset `assets`
  gives no code;
- a `provider_exclusions` rule with a provider or method that is not uppercase letters, digits and
  `_`, an empty list, a country that is not two uppercase letters, a blank `reason`, or an asset
  `assets` gives no code;
- an unknown or never-delivered asset in `limits`, duplicate limits for one `(asset, currency)`
  pair, an inverted `min`/`max`, or a non-uppercase currency;
- `store.ssl: false` outside development when `store.host` is not loopback;
- any of the four credentials sourced from the environment outside development;
- `meld.headless.enabled: true` with no `meld.headless.providers` or no `customer` block, or a
  `meld.headless.api_version` before `2026-11-01`;
- a `store.schema` that is not a bare Postgres identifier;
- a funding schema version that is not exactly the one this build expects, in either direction;
- a missing or empty secret file, and any unknown key at any nesting level.


## The API key


**A mounted file is the default and the only mode required.** It is the one mechanism every
deployment target has: Kubernetes, ECS, Docker, docker-compose, a VM with systemd. Storing
ciphertext in a database was considered and rejected: without a KMS the key that decrypts it
must be readable unattended, so it lives in a file, which is where the API key could have lived
to begin with. That moves the secret and leaves the lock beside it.

Requirements: outside the image, `0400`, owned by the non-root runtime user, and **no default
path or placeholder baked in**, because a missing mount must stop the process rather than resolve to
something we shipped.

**Rotation: replace the file contents, restart.** There is no version state machine, because
this is an *outbound* credential: exactly one value is correct at a time and we are the only
party presenting it, so the overlap window an inbound credential needs does not exist.

In process the key lives in a type whose `toString`, `toJSON` and `inspect` hooks all return
`[redacted]`, and reading it requires calling `expose()`, which is greppable, so *"where is the
key used"* has an exact answer. There are three secrets (the Meld key, the JWT signing key and the
CloudSQL password) and four `expose()` call sites: one in the Meld client, two in `startup`'s HKDF
derivation, and one where the store builds its pool.

> [!NOTE]
> Node cannot erase a string. `Buffer` contents can be overwritten, but the value must become a
> string to reach an HTTP header, and strings are immutable and GC-managed. This guards against
> *accidental disclosure* (logging, serialising, inspecting) and relies on process isolation
> for the rest. Stated plainly rather than implying a guarantee that does not exist.

**The JWT signing key is a second, separate secret** with its own rotation model. It is redacted
in exactly the same way as the Meld key and never reaches a client, but the bearer tokens it signs
are an *inbound* credential (the opposite of the Meld key's outbound shape), so rotation *should*
keep the previous key verifying for one token TTL. **That overlap is designed and not built.**
Only one key verifies today, so rotating it invalidates every token minted under the previous one
and every client holding one must re-run the handshake. The TTL (`token_ttl_s`) is what bounds the
damage; see [Before this can serve real traffic](../README.md#before-this-can-serve-real-traffic).
Re-vetting a token's `aud` against the *current* `allowed_products` on every check does work, so
dropping a product from config revokes its tokens within one TTL.

**The JWT signing key must be at least 32 bytes**, refused at boot below that. HKDF expands it into
both the challenge MAC key and the HS256 token key without creating entropy that was not there,
and `jose` will sign HS256 with a single byte. So a short mount leaves the whole personhood gate
brute-forceable offline from one captured token. Generate one with `openssl rand -base64 32`.
