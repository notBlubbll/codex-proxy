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
  <a href="docs/images/dashboard.png"><img src="docs/images/dashboard.png" width="370" alt="Full Codex dashboard in OpenCode Desktop, with usage charts and six accounts"></a>
</p>

### Usage overview

![24-hour overview with 236M tokens, a 97.49% cache hit rate and an estimated cost of $160.68](docs/images/overview.png)

Choose **Today**, **24h**, **7d**, **30d** or **All** to see token totals, the cache hit rate and estimated API cost for that period. The totals combine proxy requests with local OpenCode `openai` activity. The dollar figure is an estimate, separate from your subscription bill.

### 5-hour and weekly quota

![Active account acc4 has used 35% of its 5-hour quota and 5% of its weekly quota](docs/images/quota.png)

The current dashboard combines both bars in one card. Each percentage averages the accounts with a reading for that window, including cooling accounts. The timer shows the next reset and the ring shows the higher average. The screenshot shows the earlier single-account view.

### Tokens by model

![GPT-6.3 Astra occupies 72% of the token map](docs/images/tokens-by-model.png)

Larger tiles mean more tokens. Here, GPT-6.3 Astra accounts for 169M tokens, or 72% of the total. Hover over a tile to highlight the model or click it to open its details.

### Activity over time

![24-hour activity chart in Tokens mode with a peak of 16M tokens](docs/images/over-time.png)

Switch between **Requests**, **Tokens** and **Cost** to see when usage peaked. Compare Requests with Tokens to tell whether a spike came from many calls or a few large ones.

### Model details

![Models ranked by token count and percentage of total usage](docs/images/models.png)

Expand a row to see request count, cached input, reasoning tokens, latency and estimated cost. You can also switch the current session to an available model. Older **Fast** aliases still appear in usage history even when hidden from the picker.

### Fast mode and sign-in

![Accounts toolbar with Fast enabled and the Add account button](docs/images/account-controls.png)

**Add account** opens OpenCode's ChatGPT sign-in. **Fast** requests priority processing across sessions while keeping the selected model and reasoning effort. [Check OpenAI's rates](https://developers.openai.com/codex/pricing/): after the Business promotion ends on December 31, 2026, Fast turns off and asks for confirmation before you enable it again.

### Account switching

![Account list showing acc3 cooling at 100% and acc4 active](docs/images/accounts.png)

The heading shows the active account, for example **Accounts, active: acc4**. Hover over a label to see its email. **Set active** moves live sessions to that account and makes it the first choice for new sessions. Here, `acc3` is **cooling** until its 5-hour limit resets. **Logout** signs out the selected account.

## More information

- [Account selection, retries and quota tracking](docs/reference.md#accounts-and-routing)
- [Local API and dashboard RPC](docs/reference.md#local-api)
- [Configuration, stored files and tests](docs/reference.md#configuration)

Inspired by [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) and [coralbricks-proxy](https://github.com/notBlubbll/coralbricks-proxy). [MIT license](LICENSE).
