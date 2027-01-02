# codex-proxy reference

[Back to the dashboard preview](../README.md#layout--preview)

## Accounts and routing

OpenCode's native `openai` provider works on its own. The plugin adds a `codex` provider that routes through `127.0.0.1:17340`. Native `openai` requests still go directly through OpenCode. The plugin uses session hooks to handle ChatGPT limits and Fast mode on those requests.

### Sign-in and storage

- **Add account** starts OpenCode's ChatGPT OAuth flow. OpenCode stores and refreshes the connection, and the plugin reads plan usage with that sign-in. If that flow is unavailable, the plugin can fall back to Codex sign-in.
- **ChatGPT login** opens the ChatGPT sign-in in your browser for the selected account, using the ChatGPT web app's OAuth client. The plugin first asks ChatGPT whether that client accepts the local callback address (port `1455`, else `1457`); when it accepts neither, the Codex CLI sign-in opens instead. The resulting credential is saved in `accounts/` with the client it came from, and lets the plugin read plan usage. The Codex CLI sign-in can also be requested directly: pass `"client":"codex"` to `codexLogin`, and the plugin starts it on its own when ChatGPT rejects the plain sign-in.
- **Existing Codex login:** sign in with the desktop app or run `codex login` in the [Codex CLI](https://github.com/openai/codex). The plugin reads `~/.codex/auth.json` and ignores API-key logins. Changing accounts in Codex caches the previous identity. File-based token refresh writes updated tokens back to the source file.
- **Cookie:** for an account whose sign-in chatgpt.com rejects, copy the `cookie` request header from a chatgpt.com tab signed in as that account. **Cookie** on the account row opens `http://127.0.0.1:17340/cookie`, where you choose the account and paste it. The cookie is saved in the state file and sent to `chatgpt.com/backend-api/wham/usage` until it expires. Because ChatGPT's sign-in cookie is hidden from page scripts, and chatgpt.com may block page requests to the proxy, the same page also offers a script to paste into the console of a signed-in chatgpt.com tab. It reads the tab's session (`/api/auth/session`), which carries the Codex token and the session cookie's value, fetches the usage with it, shows it in a small panel and keeps it current once a minute. Its button copies the text and opens the cookie page with it, so the account is saved without pasting. The saved session normally lasts about three months; the page shows its expiry. The **Cookie** button disappears while the saved token is valid and returns when it has expired or usage becomes unreadable again.
- **Other sources:** the plugin also scans `~/.codex/auths/`, `~/.codex-proxy/accounts/`, `~/.cli-proxy-api/codex-*.json` and any extra paths configured below.
- **Duplicate sign-ins** share one dashboard row and quota snapshot per email. **Logout** can revoke the OpenCode connection, sign out the live Codex login and remove cached copies for that identity. To remove just one managed file, use `POST /accounts` with `remove`.

See [Workspace settings](../README.md#workspace-settings) for **All Open Source Software (OSS)** and model availability. See [ChatGPT Business trial and cancellation](../README.md#chatgpt-business-trial-and-cancellation) for the offer and workspace billing URL.

### Selection and limits

1. Proxy requests keep their session's account while it remains eligible. Pins persist for 14 days. The session ID also supplies the default prompt cache key.
2. New sessions prefer the active account. Otherwise the proxy picks the eligible account with the fewest live sessions, then lower quota usage and oldest last use.
3. At **99%** in either window, or on a usage-limit error, the plugin skips that account and tries the next eligible one. A confirmed limit appears as 100%. If no reset time is available, the fallback cooldown is five minutes.
4. The plugin updates quota from response headers, `codex.rate_limits` stream events and periodic plan usage checks. Missing data and placeholder zeros cannot clear an unexpired reading. Manual switching also respects cooldowns.
5. With the same requests the plugin reads ChatGPT's account check (`/backend-api/accounts/check/v4-2023-04-27`). It reports the plan and when the current subscription or trial offer ends; the dashboard shows the days left after an account's status word. Set `CODEX_PROXY_ACCOUNTS_URL=off` to skip it.

The proxy buffers streaming responses until output starts. It can retry transient errors, refresh a rejected login or switch accounts before that point. Once output begins, an interrupted stream returns `proxy_stream_interrupted`. Native OpenCode sessions get one immediate retry before output if OpenCode confirms a new connection. After output, the switch applies to the next request.

### Models and Fast mode

The `codex` provider uses the live catalog. GPT-6.0 models, GPT-6.2 models with a GPT-6.3 counterpart and separate Fast aliases start disabled. To hide OpenCode's native Fast aliases too, merge `providers.openai.models` from [opencode.codex.json](../opencode.codex.json) into your existing config. For manual provider registration, merge the full snippet.

**Balanced** is available on `openai` and `codex` models that support Low and Medium. Desktop may list it after Max. It uses Medium with a short instruction to keep routine reasoning brief and spend more effort on complex tasks, conflicting evidence or failed checks. It has no fixed token budget.

The **Ultra** reasoning variant sends `max` to OpenAI. **Fast** is independent of reasoning effort. It sends `service_tier: "priority"` on supported models for proxy and interactive ChatGPT OAuth requests. Explicit proxy tiers take precedence. The dashboard toggle starts off and persists across restarts.

Through December 31, 2026, the toggle applies only to Business accounts at the Standard usage rate. It switches off at midnight on January 1, 2027, in the proxy host's local time. Re-enabling requires confirmation. [OpenAI lists](https://developers.openai.com/codex/pricing/) 2× included usage for GPT-6.3 and 6.2, 2.5× for GPT-6.1 and 6.0, and 2× credit usage for these models.

## Local API

Base URL: `http://127.0.0.1:17340`. Keep it private. The proxy uses its own logins, and status responses can include full account emails.

| Route | Purpose |
| --- | --- |
| `GET /health` | Check whether the proxy is running. |
| `GET /v1/models`, `GET /v1/models/<id>` | List models or read one catalog entry. |
| `POST /v1/responses`, `POST /v1/chat/completions` | Send streaming or non-streaming requests. Chat Completions are translated to Responses. |
| `GET /status` | Inspect streams, retries, accounts, quota, pins, recent errors and Fast mode. |
| `GET /accounts` | List identities, their IDs and session pins. |
| `POST /accounts` | Perform one of the actions below. |
| `POST /switch` | Send `{}` for the next eligible account or `{"account":"<id>"}` for a specific one. |
| `GET /usage` | Get usage by model, account and time window, plus estimated costs. |
| `GET /usage/series` | Choose a `window` and either `bins` or a `bucket` duration in milliseconds. |

Use the account ID from `GET /accounts` in place of `<id>`. Send one JSON object per request:

| `POST /accounts` body | Action |
| --- | --- |
| `{"login":true}` | Open sign-in. |
| `{"codexLogin":true,"account":"<id>"}` | Open the ChatGPT sign-in for an account. Add `"client":"codex"` for the Codex CLI sign-in instead. |
| `POST /cookie` with `{"account":"<id>","cookie":"…"}` | Save a browser cookie for an account and read usage with it. `GET /cookie` serves the paste page. |
| `{"setActive":"<id>"}` or `{"switch":true}` | Select an account or rotate to the next one. |
| `{"logout":"<id>"}` or `{"remove":"<id>"}` | Sign out or delete only a managed cache entry. |
| `{"capture":true}` or `{"import":"path"}` | Cache current file logins or import a file. `import` also accepts an array of paths. |
| `{"pin":{"session":"<session>","account":"<id>"}}` or `{"unpin":"<session>"}` | Set or clear a session pin. |
| `{"refresh":true}` or `{"reload":true}` | Refresh tokens or reread credentials and saved quotas. |
| `{"exhaust":"<id>"}` | Mark an account as having reached its limit. |

The Desktop panel uses `codex.panel` RPC methods `status`, `usage`, `series`, `accounts`, `addAccount`, `codexLogin`, `openCookiePage`, `logoutAccount`, `setActiveAccount`, `switchAccount` and `setFastMode`. The last accepts `{"enabled":true}` or `{"enabled":false}`. After the promotion, enabling also requires `"allowExtraUsage":true`. The status fields are `fastMode`, `fastModels` and `fastPromoUntil` (Unix milliseconds or `null`).

## Configuration

The plugin stores state, usage, logs and the model cache beside `index.js` by default. Keep these files private. The `accounts/` directory contains login credentials.

| Environment variable | Default or format |
| --- | --- |
| `CODEX_HOME` | `~/.codex` |
| `CODEX_PROXY_AUTH_DIR`, `CODEX_PROXY_AUTH_FILES` | Extra login directories or explicit files |
| `CODEX_PROXY_ACCOUNTS_DIR` | `accounts/` beside the state file |
| `CODEX_PROXY_STATE`, `CODEX_PROXY_LOG` | `.codex-proxy.json`, `.codex-proxy.log` |
| `CODEX_PROXY_USAGE_JSONL`, `CODEX_PROXY_USAGE_JSON` | `.codex-usage.jsonl`, `.codex-usage.json` |
| `CODEX_PROXY_OPENCODE_DB` | `$XDG_DATA_HOME/opencode/opencode.db` or `~/.local/share/opencode/opencode.db` in plugin mode. Use `off` for proxy-only counts. |
| `CODEX_PROXY_PRICING` | `model=in/out/cached[/write],…` in USD per million tokens |
| `CODEX_PROXY_PORT` | `17340` |
| `CODEX_PROXY_UPSTREAM`, `CODEX_PROXY_TOKEN_URL` | `https://chatgpt.com/backend-api/codex`, `https://auth.openai.com/oauth/token` |
| `CODEX_PROXY_CLIENT_VERSION` | `0.180.0` |
| `CODEX_PROXY_RETRY_BUDGET_MS`, `CODEX_PROXY_MAX_ATTEMPTS` | `600000`, `12` |
| `CODEX_PROXY_KEEPALIVE_MS`, `CODEX_PROXY_UPSTREAM_IDLE_MS`, `CODEX_PROXY_HEADER_TIMEOUT_MS` | `15000`, `900000`, `60000` |
| `CODEX_PROXY_NO_REGISTER=1` | Disable automatic provider registration. |
| `CODEX_PROXY_STDERR=1` | Echo logs to stderr. |

### Usage and cost

The proxy records upstream usage in a local ledger. In plugin mode, it also reads up to 30 days of native `openai` usage from OpenCode's database in read-only mode. It counts each native response once and skips `codex` rows already in the ledger. Usage elsewhere, including the ChatGPT website, can affect plan quota without appearing in local token totals.

`Today` starts at midnight UTC. The API window names are `24u`, `24h`, `7d`, `30d` and `all`. Input includes cache reads and writes. Output includes reasoning tokens. Cost estimates use [models.dev](https://models.dev/) base rates, cache rates and long-context pricing. Fast aliases use base rates unless overridden. Models without pricing show zero cost.

### Standalone use and tests

Run `node index.js` with a file-based ChatGPT login when the plugin is not already listening on the same port. To test a stream:

```sh
curl -N http://127.0.0.1:17340/v1/responses \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-5.6-luna","input":"hi","stream":true}'
```

Run `npm test` for unit, dashboard and integration tests against a local mock upstream.
