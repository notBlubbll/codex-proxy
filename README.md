# codex-proxy

An **OpenCode V2 plugin** that lets OpenCode use your **ChatGPT / Codex subscription** models.

It is an OpenAI-only local proxy, modelled on two projects:

- **[CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)** — its OpenAI side is the Codex OAuth account pool: `~/.codex/auth.json` / CLIProxyAPI auth files, OAuth token refresh at `https://auth.openai.com/oauth/token`, the Codex dialect (`https://chatgpt.com/backend-api/codex/responses`, `Originator: codex-tui`, `ChatGPT-Account-ID`, `Session-Id`, `X-Codex-Routing-Hint`) and Responses-body normalisation (`store:false`, `stream:true`, `include: reasoning.encrypted_content`, role `system`→`developer`, …).
- **[coralbricks-proxy](https://github.com/notBlubbll/coralbricks-proxy)** — the OpenCode V2 plugin shape: a server started from `setup(ctx)` on every plugin load, a loopback HTTP proxy, per-session account pinning, pre-commit buffered SSE validation/retries, usage accounting, the **Codex Desktop usage dashboard** (`gui/`, contract 1.15) and the panel RPC.

Only **OpenAI** is implemented (no Claude / Gemini / Grok / Kimi / Meta / Devin). Multiple Codex/ChatGPT
identities are pooled and cached automatically.

## ChatGPT offer

**1 month free — no payment required:** get the **$20 Business plan free for 1 seat** (1 month free
without having to pay anything) with promo code **`WTHH7YCT5WGTRD6H`**:

https://chatgpt.com/pricing/offers?promoCode=WTHH7YCT5WGTRD6H

## Install

Copy this folder into your global plugin directory (or add the folder to `plugins` in `opencode.json(c)`):

```
~/.config/opencode/plugins/codex-proxy/
  index.js              # server: Codex proxy, identity pool/cache, token refresh, usage, RPC
  package.json          # exports ./gui-experimental -> gui/plugin.toml
  gui/                  # Desktop dashboard: the "Codex" side panel (plugin.toml format)
  opencode.codex.json   # manual provider block (only needed if auto-registration is disabled)
  accounts/             # created on demand: cached Codex identities (tokens, git-ignored)
  README.md
```

OpenCode discovers folders in `~/.config/opencode/plugins/` automatically. The plugin:

1. starts the proxy on `http://127.0.0.1:17340` (hardcoded default; override with `CODEX_PROXY_PORT`),
2. reads your existing Codex login from `~/.codex/auth.json` (`codex login` / Codex Desktop), and
3. registers the OpenCode provider **`codex`** through `ctx.provider.transform` with the live Codex model catalog and its reasoning variants.

No API key is needed in `opencode.json`. If `@opencode/plugin` is unavailable or `CODEX_PROXY_NO_REGISTER=1` is set, merge `opencode.codex.json` into your config instead.

### Use

```
opencode run -m codex/gpt-5.6-luna "hello"
```

Or pick `Codex (ChatGPT) → GPT-…` in the model picker. Reasoning variants come from the model's `supported_reasoning_levels` (e.g. `low`/`medium`/`high`/`xhigh`/`max`/`ultra`). OpenCode only accepts `none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max` as `reasoningEffort` values (sending `ultra` raises `invalid_value: Invalid value: 'ultra'`), so on models that support Codex's `ultra` tier the plain `max` variant is folded into **`ultra`** — the OpenCode UI shows **Ultra** as the top effort and the request is translated to the valid wire value `reasoningEffort: "max"`. Codex's `persistent` tier stays a separate selectable variant id, also sent as `"max"`.

> **Model availability is decided by OpenAI for your account.** The catalog endpoint lists
> every Codex model, but some are rejected for a given plan with
> `400 model_not_found: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT
> account."` (observed on a `team` plan: `gpt-5.6-luna` and `gpt-5.6-sol` worked, `gpt-6.x` were
> rejected). The proxy forwards that error unchanged; use a model your plan serves.

## Credentials

The proxy owns the credential; whatever `Authorization` header OpenCode sends is ignored.

Account sources, in priority order (first file for a given OpenAI account wins):

1. `~/.codex/auth.json` — the Codex CLI / Codex Desktop login (`auth_mode: "chatgpt"`).
2. The plugin's managed **identity cache** (`accounts/` next to the state file; `CODEX_PROXY_ACCOUNTS_DIR` overrides).
3. `CODEX_PROXY_AUTH_DIR` directories, `~/.codex/auths/`, `~/.codex-proxy/accounts/` (`*.json`).
4. CLIProxyAPI's `~/.cli-proxy-api/codex-*.json` files (same flat schema).
5. `CODEX_PROXY_AUTH_FILES` — comma/semicolon separated explicit files.

Both the Codex shape (`{ auth_mode, tokens: { access_token, refresh_token, id_token, account_id } }`)
and the CLIProxyAPI shape (`{ type:"codex", access_token, refresh_token, id_token, account_id, email,
expired, plan_type }`) are read.

**Token refresh.** Access-token expiry is read from the JWT `exp`. When it is within 2 minutes of
expiry (or the upstream answers 401), the proxy POSTs `grant_type=refresh_token` with
`client_id app_EMoamEEZ73f0CkXaXp7hrann` to `https://auth.openai.com/oauth/token`, single-flights
per account, and **writes the rotated access/refresh/id tokens back to the source file** (atomically,
preserving unknown fields) so Codex keeps working. Before refreshing it re-reads the file: if Codex
already refreshed it, the newer token is adopted instead. If the refresh token was reused/revoked,
that account is marked `needsLogin` and skipped until you log in again (`codex login`).

### Multiple identities (cached accounts)

The plugin keeps a pool of Codex/ChatGPT identities and caches them so you can switch ChatGPT accounts
in Codex without losing the previous one:

- **Automatic cache on identity switch.** When `~/.codex/auth.json` changes to a different OpenAI
  account (new `account_id`), the previous identity is written to `accounts/codex-<label>-<id>.json`
  (CLIProxyAPI auth-file schema, mode 0600) before the new login is adopted. Both stay pooled.
- **Capture.** `POST /accounts {"capture": true}` caches every currently loaded identity into
  `accounts/` immediately — do this before logging into another account in Codex if you want to keep
  the current one.
- **Import.** `POST /accounts {"import": "C:\\path\\to\\auth.json"}` (or an array of paths) copies any
  Codex auth file — e.g. the `~/.codex/auth.json` from another PC or Codex home — into the identity
  cache. Imported identities are pooled and refreshed like the live login.
- **Remove.** `POST /accounts {"remove": "acc-…"}` deletes a cached identity file (the live
  `~/.codex/auth.json` and external files are never deleted).
- Cached identities are refreshed and written back in place, exactly like the live login. The
  dashboard's **Accounts** section lists all identities, their source (`live` / `cached`), plan,
  5h/weekly quota usage, reset countdowns, cooldown/login state and live sessions.

Every account file in the sources above becomes a pooled account:

- **One session, one account.** The first request of an OpenCode session (`x-opencode-session-id`)
  pins it to the usable account with the fewest live sessions (ties: lowest quota usage, then oldest
  use). Pins persist in `.codex-proxy.json` for 14 days. No round-robin; a turn never flips accounts
  mid-flight.
- **Affinity for prompt caching.** `prompt_cache_key` (when not supplied) and the upstream
  `Session-Id` / `session_id` headers are derived from the OpenCode session, so the same session
  keeps hitting the same prompt cache (observed ~99% cached input on follow-up turns).
- **Quota + failover.** `x-codex-primary/secondary-used-percent`, reset times and plan type are
  captured from upstream response headers and shown in `/status`. A 429 (e.g.
  `usage_limit_reached`) puts that account on cooldown until `resets_at` / `resets_in_seconds` /
  `Retry-After` and the request fails over to another usable account; the pin moves too. When no
  usable account remains the real 429 error is returned.

## Usage dashboard (OpenCode Desktop)

`gui/` is the OpenCode Desktop GUI part in the `plugin.toml` format (contract 1.15); `package.json`
points `./gui-experimental` at `./gui/plugin.toml`. `gui/init.js` registers the **Codex** side panel
plus the command **Codex: Show usage**; all data comes from the `codex.panel` RPC (`usage`, `status`,
`series`, `accounts`) instead of a loopback fetch. Files under `gui/` are plain CommonJS (no build
step), loaded by Desktop as they are.

The tab follows the same layout as the coralbricks-proxy panel and OpenCode's Context page:

- **Header** — like Prism's plan-quota header, a progress ring leads with the live Codex login's
  highest quota window (percentage, reset countdown in the tooltip), followed by tokens, cache-hit %
  and the estimated API-equivalent cost (or tokens, requests, cache-hit % and cost when no quota is
  known yet), with `Today` (UTC midnight),
  `24h`, `7d`, `30d` and `All` switches.
- **5-hour + Weekly usage blocks** — two separate Prism-style blocks at the top, right above "Tokens by
  model", for the live Codex identity (or the first identity with quota data): clock icon, window
  label, percentage, threshold-coloured progress bar (`text-muted` → `status-warning` at 80% →
  `status-danger` at 100%), and the account label + reset countdown.
- **Share rail + tile map** — "Tokens by model" squarified treemap; hover/pin a tile or model to
  filter the rest of the tab. Models are tinted by family (`astra` / `sol` / `terra` / `luna` / `gpt`).
- **Over time** — time strip fed by `series` with `Requests` / `Tokens` / `Cost` modes, peak and total labels.
- **Models** — per-model ledger rows: share bar, token count, share %, expandable details (requests,
  API-equivalent cost, average latency, first token, input/cached/uncached, output/reasoning) and a "Switch this session to
  …" action that calls `Composer.SetModel("codex", modelID)`.
- **Accounts** — cached identities and the live Codex login at the bottom of the tab (after Recent
  errors, like the Keys section on coralbricks-proxy): label, plan, source tag, compact quota summary
  (`5-hour 4% · Weekly 1%`; window labels follow `x-codex-primary/secondary-window-minutes` when
  upstream sends them) and status (live sessions, cooling countdown, login needed).
- **Recent errors** — the newest upstream failures recorded by `/status`.

Desktop asks for confirmation the first time it loads a plugin's GUI part; accept it to see the
**Codex** tab.

## Behaviour

**Pre-commit buffering.** Upstream SSE is buffered and validated until the first output-bearing
event (`response.output_item.added`, text/reasoning delta, function call arguments, …). While
waiting, the proxy already sent `200 text/event-stream` headers and emits `: keepalive` comments
every 15 s so OpenCode's header timeout cannot trip during retries or slow reasoning. Any failure
before commit — HTTP 5xx, network error, 401 (after refresh), 429 (switch account), invalid SSE,
in-band retryable `error`/`response.failed`, early close — discards the buffer and retries the same
body. Non-retryable errors (400 `invalid_request_error` / `model_not_found` / context overflow) are
forwarded immediately without retry. Patient retries run within a 10-minute budget (12 attempts)
with backoff 300 ms → 8 s.

**Post-commit.** Once output started, events are validated and forwarded live. If the upstream dies
mid-stream the client receives a schema-valid `event: error` (`{"type":"error","code":"proxy_stream_interrupted",…}`).

**Request normalisation (Responses → Codex).** `stream:true`, `store:false`,
`include:["reasoning.encrypted_content", …]`, `parallel_tool_calls` default `true`, output budget
copied from `max_completion_tokens`/`max_tokens` (min 16), `instructions` default `""`, role
`system`→`developer`, empty function-call `arguments`→`"{}"`, `prompt_cache_key` filled from the
session, and unsupported fields dropped (`temperature`, `top_p`, `truncation`,
`prompt_cache_retention`, `prompt_cache_options`, `user`, `previous_response_id`, `stream_options`,
`max_completion_tokens`, `max_tokens`). Upstream headers: `Authorization: Bearer <access_token>`,
`ChatGPT-Account-ID`, `Originator: codex-tui`, `User-Agent: codex-tui/…`, `Version`,
`session_id`, `Session-Id` (cache key), `X-Codex-Routing-Hint: model=<model>;tier=<service_tier>`.

**Chat Completions too.** `POST /v1/chat/completions` (stream and non-stream) is translated to
Responses for other OpenAI clients: system/developer messages → `instructions`, assistant
`tool_calls` → `function_call` items, `tool` messages → `function_call_output`, tools/tool_choice/
reasoning_effort/response_format mapped, and responses events back to `chat.completion(.chunk)`
including `reasoning_content`, `tool_calls`, usage and `[DONE]`.

## Routes (`http://127.0.0.1:17340`)

| Route | Meaning |
|---|---|
| `POST /v1/responses` | OpenAI Responses API (stream or non-stream) |
| `POST /v1/chat/completions` | OpenAI Chat Completions (stream or non-stream) |
| `GET /v1/models`, `GET /v1/models/<id>` | Codex model catalog (OpenAI list shape + Codex metadata) |
| `GET /status` | active streams, retries, accounts (masked), quota, pins, sessions, recent errors |
| `GET /accounts` | registered Codex identities (never tokens), source kind, quota, pins, cache counts |
| `POST /accounts` | `{"capture":true}`, `{"import":"path" \| ["path",…]}`, `{"remove":"acc-…"}`, `{"pin":{"session":"ses_…","account":"acc-…"}}`, `{"unpin":"ses_…"}`, `{"refresh":true}`, `{"reload":true}` |
| `GET /usage` | requests/tokens (input, output, reasoning, cached, cost, cache-hit %, avg ms, TTFT) per `24u`/`24h`/`7d`/`30d`/`all`, per model and per account, plus the pricing table |
| `GET /usage/series` | time buckets `?window=24u\|24h\|7d\|30d\|all&bucket=<ms>`; `&bins=N` returns the dashboard's N-bin series |
| `GET /health` | liveness |

Usage is recorded from the upstream's own `usage` in the terminal `response.completed` event into
`.codex-usage.jsonl` (pruned at 30 days / 5 MB) and `.codex-usage.json`.

**Cost.** ChatGPT bills the subscription flat-rate, so each request also stores an **estimated
API-equivalent cost** (`cost`, USD) computed from models.dev `openai` pricing per 1M tokens: uncached
input at the input rate, cached input at the cache-read rate, cache writes at the cache-write rate,
output at the output rate, and the doubled `>272k` context tier when a request's input exceeds 272,000
tokens. Pricing covers every current Codex catalog model (`gpt-5.6-*`, `gpt-6*`, `gpt-5.5`,
`gpt-reserve`, `codex-auto-review`); unknown models cost 0. Override or add rates with
`CODEX_PROXY_PRICING="model=in/out/cached[/write],…"` (USD per 1M tokens). Older usage records without
a `cost` field are priced on load.

The desktop panel RPC surface is registered as `codex.panel` (`status`, `usage`, `series`, `accounts`).

## Environment overrides

| Variable | Default |
|---|---|
| `CODEX_PROXY_PORT` | `17340` |
| `CODEX_PROXY_UPSTREAM` | `https://chatgpt.com/backend-api/codex` |
| `CODEX_PROXY_TOKEN_URL` | `https://auth.openai.com/oauth/token` |
| `CODEX_HOME` | `~/.codex` |
| `CODEX_PROXY_AUTH_DIR` / `CODEX_PROXY_AUTH_FILES` | extra account sources |
| `CODEX_PROXY_STATE` / `CODEX_PROXY_USAGE_JSONL` / `CODEX_PROXY_USAGE_JSON` / `CODEX_PROXY_LOG` | files next to `index.js` |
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
`curl -N http://127.0.0.1:17340/v1/responses -H 'content-type: application/json' -d '{"model":"gpt-5.6-luna","input":"hi","stream":true}'`.

## Notes / limitations

- Only `chatgpt` OAuth logins are used; Codex API-key mode (`auth_mode: "apikey"`) is ignored.
- `POST /v1/responses/compact` is not implemented (OpenCode compacts through `/v1/responses` itself).
- Images/audio in `input` are forwarded as Responses content parts; nothing is captioned or resized.
- Prompt-cache hits require `prompt_cache_key`/`Session-Id` stability, which the per-session
  derivation provides. Changing accounts (failover) loses that account's cache, as with CLIProxyAPI.
- Never share this endpoint: it exposes your ChatGPT subscription to anything that can reach
  `127.0.0.1:17340`.
