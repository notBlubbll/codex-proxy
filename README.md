# codex-proxy

Use your **ChatGPT / Codex subscription** inside **OpenCode** — no OpenAI API key needed.

codex-proxy is an OpenCode V2 plugin. It runs a small local OpenAI-compatible proxy (default
`http://127.0.0.1:17340`), reuses the ChatGPT login that **Codex** already stores on your computer,
keeps that login fresh, and registers a **`codex`** provider in OpenCode with the live Codex model
catalog and its reasoning variants. It also adds a **Codex** usage dashboard to OpenCode Desktop.

It is OpenAI-only and modelled on two projects:

- **[CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)** — its OpenAI side is the Codex OAuth
  account pool: `~/.codex/auth.json` / CLIProxyAPI auth files, token refresh, the Codex backend
  (`https://chatgpt.com/backend-api/codex/responses`, `Originator: codex-tui`, `ChatGPT-Account-ID`,
  `Session-Id`, `X-Codex-Routing-Hint`) and Responses body normalisation.
- **[coralbricks-proxy](https://github.com/notBlubbll/coralbricks-proxy)** — the OpenCode V2 plugin
  shape: local proxy started from `setup(ctx)`, per-session pinning, buffered SSE retries, usage and
  cost accounting, the Desktop panel (`gui/`, contract 1.15) and its RPC surface.

## ChatGPT offer

**1 month free — no payment required:** get the **$20 Business plan free for 1 seat** (1 month free
without having to pay anything) with promo code **`WTHH7YCT5WGTRD6H`**:

https://chatgpt.com/pricing/offers?promoCode=WTHH7YCT5WGTRD6H

> **IMPORTANT: You MUST UNSUBSCRIBE (cancel) before the trial ends — otherwise it will deduct
> money at the end of the next month when the free trial ends. Cancel the billing at
> https://admin.openai.com/workspace/YOUR_WORKSPACE_ID/billing (replace `YOUR_WORKSPACE_ID`).**

### Creating multiple accounts

- You can create more ChatGPT accounts right now using the **same credit card**, though the same card
  **may not work** for every account — a credit card is required when signing up.
- You do **not** need a new Gmail address for each one: Gmail plus-addressing gives you unlimited
  separate ChatGPT accounts on a single mailbox — `yourname+key1@gmail.com`, `yourname+key2@gmail.com`,
  … where the `+xyz` part can be anything you want (e.g. `key1`, `key2`). Each alias is its own
  account; sign in to each one once (**Add account** or Codex) and codex-proxy caches them as separate
  identities.
- The Gmail `+xyz` trick might not work (ChatGPT may reject or merge plus-addressed signups); if it
  doesn't, **https://addy.io** works for creating separate aliases/accounts.

## Quick start

> **The whole proxy is optional.** OpenCode has native ChatGPT OAuth built in, so you can just sign in
> there and use ChatGPT models without codex-proxy. codex-proxy is for when you want more: quicker
> usage tracking, spillover to another account when one hits its limit, smart routing, and the usage
> dashboard. Native OpenCode OAuth works fine on its own, but it won't offer the dashboard, usage
> tracking or smart routing.

**1. Sign in once per ChatGPT account — Codex itself is optional.** The easiest way: install the
plugin (step 2), open the **Codex** dashboard tab and click **Add account** (OpenCode's own ChatGPT
OAuth). The new account starts **unconfirmed** and uses locally tracked usage. Click **Codex login**
on an unconfirmed account to run codex-proxy's **emulated Codex OAuth** in your browser with all of
Codex's permissions (client `app_EMoamEEZ73f0CkXaXp7hrann`, scopes
`openid profile email offline_access api.connectors.read api.connectors.invoke`) — **Codex does not
need to be installed**. That unlocks the real 5-hour / Weekly plan quota. If you already use Codex,
the plugin also reads its login from `~/.codex/auth.json` automatically:

- **ChatGPT desktop app (includes Codex):** download and install it from
  **https://chatgpt.com/download/** (Windows, macOS, Linux), start the app, sign in with your ChatGPT
  account and open **Codex**.
- **or Codex CLI:** install from **https://github.com/openai/codex** (e.g.
  `npm install -g @openai/codex`), then run `codex login` once and approve the browser sign-in
  (`codex login --device-auth` if you have no browser handy). Check with `codex login status` — it
  should say `Logged in using ChatGPT`.

Codex (when installed) saves its login in **`~/.codex/auth.json`**, which codex-proxy reads
automatically. Accounts added through **Add account** are OpenCode's own "Sign in with ChatGPT" OAuth
connections (mirrored automatically). Clicking **Codex login** saves an emulated Codex credential in
`accounts/` (full Codex permissions, so it can read the 5-hour / weekly plan usage from
`wham/usage`).

> **Tip:** if Codex models are restricted for your workspace, enable **All Open Source Software (OSS)**
> under External access: **https://admin.openai.com/external-access**. The workspace-specific page
> (`https://admin.openai.com/workspace/YOUR_WORKSPACE_ID/external-access`) is optional — it inherits
> the organization setting.

**2. Install this plugin.** Copy this folder to `~/.config/opencode/plugins/codex-proxy/` (or add the
folder to `plugins` in `opencode.json(c)`):

```
~/.config/opencode/plugins/codex-proxy/
  index.js              # server: Codex proxy, identity pool/cache, token refresh, usage, RPC
  package.json          # exports ./gui-experimental -> gui/plugin.toml
  gui/                  # Desktop dashboard: the "Codex" side panel (plugin.toml format)
  opencode.codex.json   # manual provider block (only if auto-registration is disabled)
  accounts/             # created on demand: cached Codex identities (tokens, git-ignored)
  README.md
```

OpenCode discovers folders in `~/.config/opencode/plugins/` automatically. The plugin starts the proxy
on `http://127.0.0.1:17340`, reads your Codex login, and registers the **`codex`** provider through
`ctx.provider.transform`. No API key is needed in `opencode.json`. Every registered model carries
API-equivalent pricing (USD per 1M tokens, base rates plus the >272k context tier) from the same
models.dev table the dashboard uses; `opencode.codex.json` has matching `cost` entries on every
model. The older 6.0 models (`gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`) and any 6.2 model with a 6.3
counterpart (`gpt-6.2-astra`) are registered disabled by default (and marked `"disabled": true` in
`opencode.codex.json`); they stay callable through the proxy. The snippet's `providers.openai.models`
block disables the separate `-fast` aliases in OpenCode. Merge that block into your `opencode.json`
to hide them when using automatic registration. Use the dashboard's **Fast** button with a base model.
If `@opencode/plugin` is unavailable
or `CODEX_PROXY_NO_REGISTER=1` is set, merge `opencode.codex.json` into your config instead.

**3. Use it.**

```
opencode run -m codex/gpt-5.6-luna "hello"
```

Or pick **Codex (ChatGPT) → GPT-…** in the model picker. Reasoning variants come from the model's
`supported_reasoning_levels` (`low`/`medium`/`high`/`xhigh`/`max`/`ultra`/`persistent`). OpenCode only
accepts `none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max` as `reasoningEffort` values (sending
`ultra` raises `invalid_value`), so on models that support Codex's `ultra` tier the plain `max` variant
is folded into **`ultra`** — the UI shows **Ultra** as the top effort and the request is translated to
the valid wire value `reasoningEffort: "max"`. `persistent` stays a separate selectable variant id,
also sent as `"max"`.

> **Model availability is decided by OpenAI for your account.** The catalog endpoint lists every Codex
> model, but some are rejected for a given plan with `400 model_not_found: "The 'gpt-6.3-astra' model is
> not supported when using Codex with a ChatGPT account."` (observed on a `team` plan: `gpt-5.6-luna`
> and `gpt-5.6-sol` worked, `gpt-6.x` were rejected). The proxy forwards that error unchanged; use a
> model your plan serves.

## How credentials are read

**Where the login lives.** Codex (desktop app or CLI) stores its ChatGPT login in
`~/.codex/auth.json` (`CODEX_HOME` overrides the folder). The file looks like:

```json
{
  "auth_mode": "chatgpt",
  "tokens": {
    "access_token": "…",
    "refresh_token": "…",
    "id_token": "…",
    "account_id": "…"
  },
  "last_refresh": "…"
}
```

**What codex-proxy does.** On startup and before requests it scans that file, reads the tokens, and
derives the account id, email and plan from the token claims. It ignores whatever `Authorization`
header OpenCode sends — the proxy owns the credential. No API key or token needs to be copied into
`opencode.json`.

**Token refresh is automatic.** The proxy reads the access token's expiry. When it is within 2 minutes
of expiring (or the upstream answers 401), it exchanges the refresh token at
`https://auth.openai.com/oauth/token` (client id `app_EMoamEEZ73f0CkXaXp7hrann`), single-flights
concurrent refreshes, and **writes the rotated access/refresh/id tokens back to the source file**
atomically, so Codex stays signed in too. If Codex already refreshed the file first, the newer token is
adopted instead. If the refresh token was revoked or reused, that identity is marked `needsLogin` and
skipped until you sign in again.

**Do you log in once per account? Yes.** Codex keeps **one active ChatGPT account** in
`~/.codex/auth.json`, so you sign in once for each ChatGPT account you want to use:

- Signing into another account in Codex replaces `auth.json`. codex-proxy notices the new
  `account_id` and **automatically caches the previous identity** into `accounts/`, so you do not lose
  it — both identities stay in the pool.
- You can also cache the current login up front with `POST /accounts {"capture": true}`, or copy an
  `auth.json` from another PC / Codex home with `POST /accounts {"import": "C:\\path\\to\\auth.json"}`.
- After that, **no repeated logins**: the proxy refreshes tokens for every cached identity in place.
  You only sign in again if a refresh token expires/is revoked, or to add a brand-new account.

**Account sources**, in priority order (the first file for a given OpenAI account wins):

1. `~/.codex/auth.json` — the Codex desktop app / CLI login (`auth_mode: "chatgpt"`).
2. The plugin's managed **identity cache** (`accounts/` next to the state file;
   `CODEX_PROXY_ACCOUNTS_DIR` overrides).
3. `CODEX_PROXY_AUTH_DIR` directories, `~/.codex/auths/`, `~/.codex-proxy/accounts/` (`*.json`).
4. CLIProxyAPI's `~/.cli-proxy-api/codex-*.json` files (same flat schema).
5. `CODEX_PROXY_AUTH_FILES` — comma/semicolon separated explicit files.
6. **OpenCode's own OpenAI OAuth credentials** — every OAuth connection of OpenCode's `openai`
   integration (`chatgpt-token-sharing` "Sign in with ChatGPT", plus the legacy Codex browser/device
   methods) is mirrored automatically as an `opencode` identity. Token-sharing credentials are resolved
   live through OpenCode's credential store (OpenCode refreshes them itself) and use
   `https://api.openai.com/v1` for responses/models; legacy Codex methods use the Codex backend.

Both the Codex shape shown above and the CLIProxyAPI shape (`{ type:"codex", access_token,
refresh_token, id_token, account_id, email, expired, plan_type }`) are read. Codex API-key mode
(`auth_mode: "apikey"`) is ignored — only ChatGPT logins are used.

### Multiple identities (cached accounts)

The plugin keeps a pool of Codex/ChatGPT identities and caches them so switching accounts in Codex
never loses the previous one:

- **Automatic cache on identity switch** — when `~/.codex/auth.json` changes to a different
  `account_id`, the previous identity is written to `accounts/codex-<label>-<id>.json` (CLIProxyAPI
  schema, mode 0600) before the new login is adopted. Both stay pooled.
- **Capture** — `POST /accounts {"capture": true}` caches every currently loaded identity into
  `accounts/` immediately. Do this before logging into another account if you want to keep the current
  one.
- **Import** — `POST /accounts {"import": "C:\\path\\to\\auth.json"}` (or an array of paths) copies any
  Codex auth file into the identity cache.
- **Remove** — `POST /accounts {"remove": "acc-…"}` deletes a cached identity file (the live
  `~/.codex/auth.json` and external files are never deleted).
- **Add account (piggybacks OpenCode's Add OAuth flow)** — click **Add account** in the dashboard's
  Accounts section (or call `POST /accounts {"login": true}`). It starts the **same OAuth flow as
  OpenCode's own "Sign in with ChatGPT" button**: it calls OpenCode's
  `/api/integration/openai/connect/oauth` with method `chatgpt-token-sharing`, opens the returned
  `auth.openai.com` authorization URL in your browser, and polls OpenCode's attempt status. OpenCode
  stores the resulting credential in its own credential store; the new account appears in Accounts
  automatically as an `opencode` identity. If OpenCode's OAuth endpoint is unavailable it falls back
  to the **emulated Codex OAuth** flow below (no Codex install needed). Expired/revoked OpenCode
  credentials (e.g. old duplicate sign-ins) are removed from OpenCode's store once and retried with
  backoff instead of spamming the log every sync.
- **Codex login (emulated Codex OAuth, full Codex permissions)** — for 5h/weekly plan usage on
  token-sharing-only accounts, codex-proxy runs the Codex CLI OAuth flow itself: client
  `app_EMoamEEZ73f0CkXaXp7hrann`, scopes `openid profile email offline_access api.connectors.read
  api.connectors.invoke`, PKCE S256, local callback on `127.0.0.1:1455` (fallback `1457`),
  `originator=codex_cli_rs` (plus `login_hint` for the chosen account). It is **manual**: click
  **Codex login** on an unconfirmed account row (or call
  `POST /accounts {"codexLogin": true, "account": "<account-id>"}`); it is never started
  automatically. It can also be used as the Add account fallback — **Codex does not need to be
  installed**. The resulting credential is a full Codex login saved in `accounts/` and is used to
  read `wham/usage`.
- **Unconfirmed accounts** — a token-sharing account with no Codex login for its email is marked
  **unconfirmed**. codex-proxy still tracks its usage locally (tokens/requests in 5h and 7d), but
  the 5-hour / Weekly quota is shown as **"Usage not visible due to missing Codex auth"** instead of a
  percentage. Clicking **Codex login** confirms it and switches those blocks to real plan quota.
- **Logout** — every row in the Accounts section has a **Logout** button (or call
  `POST /accounts {"logout": "<account-id>"}`). For `opencode` identities it revokes the token and
  deletes the credential through OpenCode's `/api/credential/<id>` endpoint; for cached identities it
  deletes the cached file; for the live `~/.codex/auth.json` it runs `codex logout` (or removes the
  file) and drops cached copies of that identity.

The same ChatGPT account can exist through several credentials at once (OpenCode OAuth, the live
`~/.codex/auth.json` login, a cached copy). They are deduplicated by email into **one** visible
identity — OpenCode token-sharing OAuth is preferred, then legacy OpenCode OAuth, then the live Codex
login, then cached copies — and share the freshest quota snapshot. **Logout** removes every credential
for that account.

Every identity in the pool is used as follows:

- **One session, one identity.** The first request of an OpenCode session
  (`x-opencode-session-id`) pins it to the usable identity with the fewest live sessions (ties: lowest
  quota usage, then oldest use). Pins persist in `.codex-proxy.json` for 14 days. No round-robin; a
  turn never flips identities mid-flight.
- **Prompt-cache affinity.** `prompt_cache_key` (when not supplied) and the upstream `Session-Id` /
  `session_id` headers are derived from the OpenCode session, so a session keeps hitting the same
  prompt cache (observed ~99% cached input on follow-up turns).
- **Quota + failover.** `x-codex-primary/secondary-used-percent`, window minutes, reset times and
  plan type are captured from upstream response headers and `codex.rate_limits` stream events.
  A 30s background check refreshes `wham/usage` about once a minute. A 429 or usage-limit error
  (including an HTTP 400 with "ChatGPT usage
  limit reached…") puts that identity on cooldown until its reset and the request fails over to
  another usable identity; the pin moves too. When none is usable, the real 429 error is returned.
- **Auto-switch at the quota limit.** ChatGPT can report 99% at the limit. When either the 5-hour
  or weekly window reaches 99%, or the active account returns a usage-limit error, codex-proxy switches to
  the next visible identity (acc1 → acc2 → …) that still has quota left, repins live sessions, and
  activates the matching OpenCode credential. A usage-limit error also marks that account's current
  window 100% (even if `wham/usage` still says 99%). The proxy saves the reset time with the
  percentage, including weekly resets up to seven days away. If neither the error nor the cached
  window supplies a reset, it uses a five-minute cooldown. The dashboard shows **cooling** with a countdown
  when the reset time is known. **Set active** stays visible but disabled while cooling.
  Routing and manual activation skip cooling accounts until all reached windows reset.
  Manual switch: `POST /switch` or `POST /accounts {"switch": true}` (next with quota) /
  `{"switch":"<account-id>"}` (specific account); `POST /accounts {"exhaust":"<account-id>"}` marks
  one as reached.
- **Native OpenAI sessions in OpenCode V2.** These requests bypass the local proxy.
  The plugin tracks the OpenAI OAuth connection at dispatch and uses OpenCode's step
  events and retry hook to catch `provider.chatgpt-limit`, including errors inside
  HTTP 200 streams. It cools the failed account and checks whether another session
  already switched. Before any output, it requests one immediate retry on the first
  failure if OpenCode confirms a different eligible connection. After output starts,
  the switch applies to the next request. If no eligible connection is available,
  OpenCode shows the original error.

## Usage dashboard (OpenCode Desktop)

`gui/` is the OpenCode Desktop GUI part in the `plugin.toml` format (contract 1.15); `package.json`
points `./gui-experimental` at `./gui/plugin.toml`. `gui/init.js` registers the **Codex** side panel
and the command **Codex: Show usage**; all data comes from the `codex.panel` RPC (`usage`, `status`,
`series`, `accounts`) instead of a loopback fetch. Files under `gui/` are plain CommonJS (no build
step), loaded by Desktop as they are.

The tab follows the same layout as the coralbricks-proxy panel and OpenCode's Context page, top to
bottom:

- **Header** — like Prism's plan-quota header, a progress ring leads with the live Codex login's
  highest quota window (percentage, reset countdown in the tooltip), followed by tokens, cache-hit %
  and the estimated API-equivalent cost (or tokens, requests, cache-hit % and cost when no quota is
  known yet), with `Today` (UTC midnight), `24h`, `7d`, `30d` and `All` switches.
- **5-hour + Weekly usage blocks** — two separate Prism-style blocks right above "Tokens by model"
  for the **active account** (or the first identity with quota data): clock icon, window label,
  percentage, threshold-coloured progress bar (`text-muted` → `status-warning` at 80% →
  `status-danger` at 100%), neutral identity label (`acc1`, `acc2`, …) and reset countdown. When the
  active account is unconfirmed (no Codex login) they are replaced by **"Usage not visible due to
  missing Codex auth"**; a confirmed account with no quota reading yet shows a `—` placeholder.
- **Share rail + tile map** — "Tokens by model" squarified treemap; hover/pin a tile or model to
  filter the rest of the tab. Models are tinted by family (`astra` / `sol` / `terra` / `luna` / `gpt`).
- **Over time** — time strip fed by `series` with `Requests` / `Tokens` / `Cost` modes, peak and total
  labels.
- **Models** — per-model ledger rows: share bar, token count, share %, expandable details (requests,
  API-equivalent cost, average latency, first token, input/cached/uncached, output/reasoning) and a
  "Switch this session to …" action that calls `Composer.SetModel("codex", modelID)`.
- **Recent errors** — the newest upstream failures recorded by `/status`.
- **Fast: Off / On** — beside **Add account**. Off by default, saved across restarts. When on, it requests
  `service_tier: "priority"` for models that advertise Fast in the Codex catalog. It applies across
  sessions to new proxy requests and interactive OpenCode `openai` requests using ChatGPT OAuth.
  Your model ID and reasoning effort stay the same. Explicit proxy tiers and separately selected
  Fast models still work with the button off. During the [ChatGPT Business promotion](https://developers.openai.com/codex/pricing/),
  the button applies only to Business accounts at the Standard usage rate. It turns off automatically
  at midnight going into January 1, 2027 (proxy host's local time). After that, enabling Fast
  shows a warning with **Cancel** and **Enable Fast**. Fast uses 2× the included quota on GPT-6.3
  and 6.2, and 2.5× on GPT-6.1 and 6.0. Credits cost 2× the Standard rate for these models.
  Dollar estimates use base model rates.
- **Accounts** — the last section of the tab. Each identity row shows a neutral label
  (`acc1`, `acc2`, … — the email is hidden and only
  appears in the hover tooltip), plan/source/status, small **5h** and **Wk** usage bars (or
  **"Usage not visible due to missing Codex auth"** for unconfirmed accounts, with local token counts in the
  row), a **Codex login** button for unconfirmed accounts, a **Set active** button (or an **Active**
  badge) and **Logout**. Setting an account active makes it the preferred identity for new sessions,
  repins live sessions to it, and activates the matching
  OpenCode credential when it is an OpenCode OAuth identity. The top usage blocks and header ring
  follow the active account.
- **Cached quota** — the proxy saves each window's last valid reading and reset time across
  reloads. Missing readings and placeholder zeros cannot clear an unexpired window. After its
  reset, a new 0% reading is accepted. If the dashboard loses contact with the proxy, it keeps
  the last available data on screen and shows a refresh warning.

Desktop asks for confirmation the first time it loads a plugin's GUI part; accept it to see the
**Codex** tab.

## Behaviour

**Pre-commit buffering.** Upstream SSE is buffered and validated until the first output-bearing event
(`response.output_item.added`, text/reasoning delta, function call arguments, …). While waiting, the
proxy already sent `200 text/event-stream` headers and emits `: keepalive` comments every 15 s so
OpenCode's header timeout cannot trip during retries or slow reasoning. Any failure before commit —
HTTP 5xx, network error, 401 (after refresh), 429 (switch identity), invalid SSE, in-band retryable
`error`/`response.failed`, early close — discards the buffer and retries the same body. Non-retryable
errors (400 `invalid_request_error` / `model_not_found` / context overflow) are forwarded immediately.
Patient retries run within a 10-minute budget (12 attempts) with backoff 300 ms → 8 s.

**Post-commit.** Once output started, events are validated and forwarded live. If the upstream dies
mid-stream the client receives a schema-valid `event: error` (`code: proxy_stream_interrupted`).

**Request normalisation (Responses → Codex).** `stream:true`, `store:false`,
`include:["reasoning.encrypted_content", …]`, `parallel_tool_calls` default `true`, output budget
copied from `max_completion_tokens`/`max_tokens` (min 16), `instructions` default `""`, role
`system`→`developer`, empty function-call `arguments`→`"{}"`, `prompt_cache_key` filled from the
session, and unsupported fields dropped (`temperature`, `top_p`, `truncation`,
`prompt_cache_retention`, `prompt_cache_options`, `user`, `previous_response_id`, `stream_options`,
`max_completion_tokens`, `max_tokens`). Upstream headers: `Authorization: Bearer <access_token>`,
`ChatGPT-Account-ID`, `Originator: codex-tui`, `User-Agent: codex-tui/…`, `Version`, `session_id`,
`Session-Id` (cache key), `X-Codex-Routing-Hint: model=<model>;tier=<service_tier>`.

**Chat Completions too.** `POST /v1/chat/completions` (stream and non-stream) is translated to
Responses for other OpenAI clients: system/developer messages → `instructions`, assistant
`tool_calls` → `function_call` items, `tool` messages → `function_call_output`,
tools/tool_choice/reasoning_effort/response_format mapped, and Responses events back to
`chat.completion(.chunk)` including `reasoning_content`, `tool_calls`, usage and `[DONE]`.

## Routes (`http://127.0.0.1:17340`)

| Route | Meaning |
|---|---|
| `POST /v1/responses` | OpenAI Responses API (stream or non-stream) |
| `POST /v1/chat/completions` | OpenAI Chat Completions (stream or non-stream) |
| `GET /v1/models`, `GET /v1/models/<id>` | Codex model catalog (OpenAI list shape + Codex metadata) |
| `GET /status` | active streams, retries, identities (masked label + full email for hover tooltips), quota, pins, sessions, recent errors |
| `GET /accounts` | registered Codex identities (never tokens), source kind, quota, pins, cache counts |
| `POST /accounts` | `{"login":true}` (OpenCode OAuth flow; falls back to emulated Codex OAuth), `{"codexLogin":true,"account":"<id>"}` (emulated Codex OAuth for an unconfirmed account), `{"logout":"acc-…" \| "oc-cred_…"}`, `{"setActive":"acc-…" \| "oc-cred_…"}`, `{"switch":true}` / `{"switch":"next"}` (next account with quota), `{"switch":"acc-…" \| "oc-cred_…"}` (specific account), `{"exhaust":"acc-…" \| "oc-cred_…"}` (mark reached), `{"capture":true}`, `{"import":"path" \| ["path",…]}`, `{"remove":"acc-…"}`, `{"pin":{"session":"ses_…","account":"acc-…"}}`, `{"unpin":"ses_…"}`, `{"refresh":true}`, `{"reload":true}` |
| `POST /switch` | switch active account: `{}` / `{"next":true}` → next with quota; `{"account":"acc-…" \| "oc-cred_…"}` → specific account |
| `GET /usage` | requests/tokens (input, output, reasoning, cached, cost, cache-hit %, avg ms, TTFT) per `24u`/`24h`/`7d`/`30d`/`all`, per model and per identity, plus the pricing table |
| `GET /usage/series` | time buckets `?window=24u\|24h\|7d\|30d\|all&bucket=<ms>`; `&bins=N` returns the dashboard's N-bin series |
| `GET /health` | liveness |

The desktop panel RPC surface is registered as `codex.panel` (`status`, `usage`, `series`,
`accounts`, `addAccount`, `codexLogin`, `logoutAccount`, `setActiveAccount`, `switchAccount`,
`setFastMode`). `setFastMode` accepts `{ "enabled": true }` or `{ "enabled": false }`.
After the promotion, enabling it also requires `"allowExtraUsage": true`. `status` reports
`fastMode`, the promotion deadline `fastPromoUntil` (Unix milliseconds or `null`), and `fastModels`.

## Usage, cost and stored files

Proxy usage comes from the upstream's `usage` in the terminal `response.completed` event and is written
to `.codex-usage.jsonl` (pruned at 30 days / 5 MB) and `.codex-usage.json`. All runtime files live
next to `index.js` by default: `.codex-proxy.json` (pins/sessions), `.codex-proxy.log`,
`.codex-models.json` (catalog cache) and `accounts/` (cached identities, mode 0600).

In plugin mode, the dashboard and `/usage` also include up to 30 days of native `openai` activity
across local OpenCode V2 projects. The plugin reads accounting fields from `session_message` in
read-only mode and keeps the results in memory. It skips `codex` rows already covered by the proxy
and counts each native response ID once. Input includes cache reads and writes; output includes
reasoning. The Today window starts at UTC midnight. Usage from other devices or the ChatGPT website
is only reflected in the separate plan quota bars. If the local database is unavailable, the proxy
keeps serving its own ledger and the last successful native snapshot.

**Cost.** ChatGPT bills the subscription flat-rate, so each request also has an **estimated
API-equivalent cost** (`cost`, USD) computed from models.dev `openai` pricing per 1M tokens: uncached
input at the input rate, cached input at the cache-read rate, cache writes at the cache-write rate,
output at the output rate, and the doubled `>272k` context tier when a request's input exceeds 272,000
tokens. Pricing covers every current Codex catalog model (`gpt-5.6-*`, `gpt-6*`, `gpt-5.5`,
`gpt-reserve`, `codex-auto-review`); Fast variants use the base model's rates unless overridden.
Unknown models cost 0. Override or add rates with
`CODEX_PROXY_PRICING="model=in/out/cached[/write],…"` (USD per 1M tokens). Older usage records without
a `cost` field are priced on load.

## Environment overrides

| Variable | Default |
|---|---|
| `CODEX_PROXY_PORT` | `17340` |
| `CODEX_PROXY_UPSTREAM` | `https://chatgpt.com/backend-api/codex` |
| `CODEX_PROXY_TOKEN_URL` | `https://auth.openai.com/oauth/token` |
| `CODEX_HOME` | `~/.codex` |
| `CODEX_PROXY_AUTH_DIR` / `CODEX_PROXY_AUTH_FILES` | extra account sources |
| `CODEX_PROXY_STATE` / `CODEX_PROXY_USAGE_JSONL` / `CODEX_PROXY_USAGE_JSON` / `CODEX_PROXY_LOG` | files next to `index.js` |
| `CODEX_PROXY_OPENCODE_DB` | plugin: `$XDG_DATA_HOME/opencode/opencode.db` (defaults to `~/.local/share/opencode/opencode.db`); standalone: `off`. Set a path to override or `off` for proxy-only counts. |
| `CODEX_PROXY_ACCOUNTS_DIR` | cached identities directory (default `accounts/` next to the state file) |
| `CODEX_PROXY_PRICING` | `model=in/out/cached[/write],…` USD per 1M tokens, overrides the models.dev table |
| `CODEX_PROXY_CLIENT_VERSION` | `0.180.0` |
| `CODEX_PROXY_RETRY_BUDGET_MS` / `CODEX_PROXY_MAX_ATTEMPTS` | `600000` / `12` |
| `CODEX_PROXY_KEEPALIVE_MS` / `CODEX_PROXY_UPSTREAM_IDLE_MS` / `CODEX_PROXY_HEADER_TIMEOUT_MS` | `15000` / `900000` / `60000` |
| `CODEX_PROXY_NO_REGISTER=1` | disable automatic provider registration (use `opencode.codex.json`) |
| `CODEX_PROXY_STDERR=1` | echo log lines to stderr (standalone debugging) |

## Standalone run + tests

```
node index.js        # standalone proxy on 127.0.0.1:17340
npm test             # unit + integration tests against a local mock Codex/OAuth upstream
```

The plugin also runs standalone (`node index.js`) for curl tests:

```
curl -N http://127.0.0.1:17340/v1/responses -H 'content-type: application/json' \
  -d '{"model":"gpt-5.6-luna","input":"hi","stream":true}'
```

## Notes / limitations

- Only `chatgpt` OAuth logins are used; Codex API-key mode (`auth_mode: "apikey"`) is ignored.
- `POST /v1/responses/compact` is not implemented (OpenCode compacts through `/v1/responses` itself).
- Images/audio in `input` are forwarded as Responses content parts; nothing is captioned or resized.
- Prompt-cache hits require `prompt_cache_key`/`Session-Id` stability, which the per-session
  derivation provides. Changing identities (failover) loses that identity's cache, as with CLIProxyAPI.
- Never share this endpoint: it exposes your ChatGPT subscription to anything that can reach
  `127.0.0.1:17340`.
