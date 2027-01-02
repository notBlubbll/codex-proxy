# codex-proxy

Use your ChatGPT subscription in **OpenCode V2**. The plugin adds a **Codex (ChatGPT)** model provider and a Desktop dashboard for usage, quota resets and account switching. When one account reaches its limit, the plugin switches to another account with quota left.

[Quick start](#quick-start) · [Workspace settings](#workspace-settings) · [Business trial and cancellation](#chatgpt-business-trial-and-cancellation) · [Layout & preview](#layout--preview) · [Configuration and API](docs/reference.md)

## Quick start

OpenCode includes ChatGPT sign-in. Install this plugin if you want the dashboard, quota tracking and automatic account switching.

1. Copy this repository to `~/.config/opencode/plugins/codex-proxy/`. OpenCode discovers the plugin automatically. No build step or OpenAI API key is required.
2. In OpenCode Desktop, approve the plugin UI and run **Codex: Show usage**. Choose **Add account** to sign in with ChatGPT. Existing OpenCode OAuth connections and `~/.codex/auth.json` are picked up automatically.
3. Pick a model under **Codex (ChatGPT)** or try it from the terminal:

   ```sh
   opencode run -m codex/gpt-5.6-luna "hello"
   ```

Accounts added through **Add account** read their 5-hour and weekly usage with that sign-in. If a row still shows **unconfirmed**, you can see local token counts, or choose **ChatGPT login** on that row to authorize access to plan quota. This opens a browser and works without the Codex CLI. When the sign-in page asks for a phone number, use **Cookie** instead: copy the `cookie` header of a request from a chatgpt.com tab signed in as that account, and paste it on the page the button opens. That page also has a small script to paste into the chatgpt.com console. It reads the usage in the tab, keeps it current and copies it with its button. Paste that text into the page's box and the account is saved.

> **Keep the proxy local.** Any app that can reach `http://127.0.0.1:17340` can use your subscription. Keep the `accounts/` directory, runtime files and logs private.

### Workspace settings

If your workspace restricts Codex access, ask an organization admin to review [External access](https://admin.openai.com/external-access) and enable **All Open Source Software (OSS)** if your organization allows it. This setting applies to other open-source clients too.

Workspaces inherit the organization setting. To check a specific workspace, replace `YOUR_WORKSPACE_ID` in `https://admin.openai.com/workspace/YOUR_WORKSPACE_ID/external-access`.

If you still get `model_not_found`, try another model. The catalog can list models your account or plan cannot use.

<details>
<summary><strong>Multiple accounts and other ways to sign in</strong></summary>

- Choose **Add account** once for each ChatGPT account. Sign-ins with the same email share one dashboard row and quota reading. Hover over an account label to check its email.
- **ChatGPT login** opens the plain ChatGPT sign-in for an account. It saves the credential in `accounts/` so the dashboard can read your 5-hour and weekly quotas.
- Already using Codex? Sign in through the [desktop app](https://chatgpt.com/download/) or install the [Codex CLI](https://github.com/openai/codex) with `npm install -g @openai/codex`. Run `codex login` or `codex login --device-auth`, then check `codex login status`. The plugin reads `~/.codex/auth.json` automatically.

</details>

## ChatGPT Business trial and cancellation

The [Business offer](https://chatgpt.com/pricing/offers?promoCode=WTHH7YCT5WGTRD6H) uses code `WTHH7YCT5WGTRD6H`. Check eligibility, the trial length, payment requirements and the renewal price at checkout.

**Cancel before the trial ends to avoid a renewal charge.** Open your workspace's billing page by replacing `YOUR_WORKSPACE_ID` in `https://admin.openai.com/workspace/YOUR_WORKSPACE_ID/billing`.

## Layout & preview

<p align="center">
  <a href="docs/images/dashboard.png"><img src="docs/images/dashboard.png" width="483" alt="Codex dashboard in OpenCode Desktop with combined quota, six model tiles and six accounts"></a>
</p>

### Usage overview

<img src="docs/images/overview.png" width="463" alt="24-hour overview: 286M tokens, 97.52% cache hit rate and an estimated API cost of $193.11">

Choose **Today**, **24h**, **7d**, **30d** or **All** to see total tokens (𝐓), cache hit rate (ℂ) and estimated API cost for that period. The totals combine proxy requests with local OpenCode `openai` activity. The dollar figure is an estimate, separate from your subscription bill.

### 5-hour and weekly quota

<img src="docs/images/quota.png" width="463" alt="Across six accounts, average usage is 57% for the 5-hour window and 20% for the week">

Each bar averages the accounts with a reading for that window, including cooling accounts. The timers show the next resets. The ring in the header shows the higher average, 57% here.

### Tokens by model

<img src="docs/images/tokens-by-model.png" width="463" alt="Six compact tiles in two rows, including GPT-5.6 Luna at 612k tokens and Luna Fast at 415k">

Every model with token usage gets a tile, even below 1%. Tiles split each row evenly, and the percentage shows each model's share of all tokens. Hover to highlight a model or click to open its details.

### Activity over time

<img src="docs/images/over-time.png" width="463" alt="24-hour activity chart in Tokens mode with a peak of 58M tokens">

Switch between **Requests**, **Tokens** and **Cost** to see when usage peaked. Compare Requests with Tokens to tell whether a spike came from many calls or a few large ones.

### Model details

<img src="docs/images/models.png" width="463" alt="Six models ranked by token count and percentage of total usage">

Expand a row to see request count, cached input, reasoning tokens, latency and estimated cost. You can also switch the current session to an available model. Older **Fast** aliases still appear in usage history even when hidden from the picker.

### Fast mode and sign-in

<img src="docs/images/account-controls.png" width="463" alt="Accounts toolbar with acc6 active, Fast enabled and the Add account button">

**Add account** opens OpenCode's ChatGPT sign-in. It appears after you choose **Edit** in the Accounts heading. **Fast** requests priority processing across sessions while keeping the selected model and reasoning effort. [Check OpenAI's rates](https://developers.openai.com/codex/pricing/): after the Business promotion ends on December 31, 2026, Fast turns off and asks for confirmation before you enable it again.

### Account switching

<img src="docs/images/accounts.png" width="463" alt="Six accounts with acc3, acc4 and acc5 cooling and acc6 active">

The heading shows the account count and active number: Accounts (6), active: **#6**. Scroll inside the list to see more accounts while keeping the account controls in view. Hover over a label to see its email.

**Edit** in the Accounts heading shows the account controls; **Done** hides them again. **Set active** moves live sessions to that account and makes it the first choice for new sessions. Cooling accounts become available again after their limits reset. **Logout** signs out the selected account.

## More information

- [Account selection, retries and quota tracking](docs/reference.md#accounts-and-routing)
- [Local API and dashboard RPC](docs/reference.md#local-api)
- [Configuration, stored files and tests](docs/reference.md#configuration)

Inspired by [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) and [coralbricks-proxy](https://github.com/notBlubbll/coralbricks-proxy). [MIT license](LICENSE).
