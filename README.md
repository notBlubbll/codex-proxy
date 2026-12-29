# codex-proxy

Use your ChatGPT subscription in **OpenCode V2**. The plugin adds a **Codex (ChatGPT)** model provider and a Desktop dashboard for usage, quota resets and account switching. When one account reaches its limit, the plugin switches to another account with quota left.

[Quick start](#quick-start) · [Layout & preview](#layout--preview) · [Configuration and API](docs/reference.md)

## Quick start

1. Copy this repository to `~/.config/opencode/plugins/codex-proxy/`. OpenCode discovers the plugin automatically. No build step or OpenAI API key is required.
2. In OpenCode Desktop, approve the plugin UI and run **Codex: Show usage**. Choose **Add account** to sign in with ChatGPT. Existing OpenCode OAuth connections and `~/.codex/auth.json` are picked up automatically.
3. Pick a model under **Codex (ChatGPT)** or try it from the terminal:

   ```sh
   opencode run -m codex/gpt-5.6-luna "hello"
   ```

If an account shows **unconfirmed**, you can still see local token counts. Choose **Codex login** on that row to authorize access to plan quota. This opens a browser and works without the Codex CLI.

> **Keep the proxy local.** Any app that can reach `http://127.0.0.1:17340` can use your subscription. Keep the `accounts/` directory, runtime files and logs private.

## Layout & preview

<p align="center">
  <a href="docs/images/dashboard.png"><img src="docs/images/dashboard.png" width="543" alt="Codex dashboard in OpenCode Desktop with combined quota, model usage and six accounts"></a>
</p>

### Usage overview

<img src="docs/images/overview.png" width="523" alt="24-hour overview: 263M tokens, 97.52% cache hit rate and an estimated API cost of $179.04">

Choose **Today**, **24h**, **7d**, **30d** or **All** to see token totals, the cache hit rate and estimated API cost for that period. The totals combine proxy requests with local OpenCode `openai` activity. The dollar figure is an estimate, separate from your subscription bill.

### 5-hour and weekly quota

<img src="docs/images/quota.png" width="523" alt="Across six accounts, average usage is 40% for the 5-hour window and 17% for the week">

Each bar averages the accounts with a reading for that window, including cooling accounts. The timers show the next resets. The ring in the header shows the higher average, 40% here.

### Tokens by model

<img src="docs/images/tokens-by-model.png" width="523" alt="Two equal-width tiles: GPT-6.3 Astra at 75% and GPT-6.3 Astra Fast at 24%">

Tiles split each row evenly so you can read the names and counts side by side. The percentage shows each model's share of all tokens. Hover to highlight a model or click to open its details. Smaller contributors appear in the model list below.

### Activity over time

<img src="docs/images/over-time.png" width="523" alt="24-hour activity chart in Tokens mode with a peak of 43M tokens">

Switch between **Requests**, **Tokens** and **Cost** to see when usage peaked. Compare Requests with Tokens to tell whether a spike came from many calls or a few large ones.

### Model details

<img src="docs/images/models.png" width="523" alt="Six models ranked by token count and percentage of total usage">

Expand a row to see request count, cached input, reasoning tokens, latency and estimated cost. You can also switch the current session to an available model. Older **Fast** aliases still appear in usage history even when hidden from the picker.

### Fast mode and sign-in

<img src="docs/images/account-controls.png" width="523" alt="Accounts toolbar with acc5 active, Fast enabled and the Add account button">

**Add account** opens OpenCode's ChatGPT sign-in. **Fast** requests priority processing across sessions while keeping the selected model and reasoning effort. [Check OpenAI's rates](https://developers.openai.com/codex/pricing/): after the Business promotion ends on December 31, 2026, Fast turns off and asks for confirmation before you enable it again.

### Account switching

<img src="docs/images/accounts.png" width="523" alt="Six accounts with acc3 and acc4 cooling and acc5 active">

The heading shows the active account, here **Accounts, active: acc5**. Hover over a label to see its email. **Set active** moves live sessions to that account and makes it the first choice for new sessions. Cooling accounts become available again after their limits reset. **Logout** signs out the selected account.

## More information

- [Account selection, retries and quota tracking](docs/reference.md#accounts-and-routing)
- [Local API and dashboard RPC](docs/reference.md#local-api)
- [Configuration, stored files and tests](docs/reference.md#configuration)

Inspired by [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) and [coralbricks-proxy](https://github.com/notBlubbll/coralbricks-proxy). [MIT license](LICENSE).
