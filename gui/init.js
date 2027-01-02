// Codex Desktop tab, window half: registers the "Codex" panel and keeps its
// data fresh from the proxy's own RPC (codex.panel). The page itself lives in
// panel.js and is loaded the first time the tab is drawn.
const plugin = require("@opencode/plugin");

const REFRESH_MS = 5000;
const SERIES_BINS = 48;
const WINDOWS = ["24u", "24h", "7d", "30d", "all"];
const TIME_MODES = ["requests", "tokens"];

// Async work goes through the host's task runner; a plain promise stands in
// when there is none, which is also what the tests provide.
function spawn(fn) {
  return typeof task !== "undefined" && task && typeof task.spawn === "function" ? task.spawn(fn) : Promise.resolve().then(fn);
}

module.exports = plugin.defineWindow((ctx) => {
  const service = (name) => {
    try {
      return ctx.GetService(name);
    } catch {
      return null;
    }
  };
  const changed = ctx.CreateSignal();
  const state = {
    status: "loading",
    error: "",
    win: "24h",
    timeMode: "tokens",
    selected: null,
    focus: null,
    showAll: false,
    accountsEdit: false,
    usage: null,
    statusReport: null,
    savingFastMode: false,
    confirmFastMode: false,
    series: null,
    seriesWindow: "",
    seriesMissing: false,
    updated: 0,
    attempt: 0,
    inFlight: false,
    rev: 0,
    active: false,
    closed: false,
  };
  const env = {
    state,
    Server: service("Server"),
    Theme: service("Theme"),
    Toast: service("Toast"),
    Composer: service("Composer"),
    Layout: service("Layout"),
    refresh: null,
    reload: null,
    addAccount: null,
    codexLoginAccount: null,
    openCookiePage: null,
    logoutAccount: null,
    setActiveAccount: null,
    setFastMode: null,
    onRender: null,
  };
  const bump = () => {
    state.rev += 1;
    changed.Fire();
  };
  env.refresh = bump;

  const seriesWindowFor = (win) => (win === "all" ? "30d" : win);

  // The app hands a plugin an RPC result as { ok, status, json: { output }, text }: the
  // method's return value sits under `output`. Anything without that wrapper (an error
  // body, for one) is returned as it is.
  function payload(response) {
    const json = response && response.json;
    if (json && typeof json === "object" && json.output && typeof json.output === "object") return json.output;
    return json;
  }

  // The most useful reason a failed call gives: its error text, the proxy's own
  // error body, or the HTTP status.
  function reasonOf(response) {
    if (!response || typeof response !== "object") return "no answer";
    if (response.error) return String(response.error).slice(0, 160);
    const body = response.json;
    if (body && typeof body === "object" && (body.message || body.type || body._tag)) {
      return `${body.type || body._tag || "error"}${body.message ? `: ${body.message}` : ""}`.slice(0, 200);
    }
    return response.status ? `HTTP ${response.status}` : "no answer";
  }

  // One refresh reads usage, live status and, when the proxy has it, the time series.
  // A stale response never overwrites a newer one.
  async function refresh(force) {
    if (state.closed) return;
    const attempt = ++state.attempt;
    state.inFlight = true;
    const call = async (method, input) => env.Server.RpcAsync("codex.panel", method, input);
    const wantsSeries = force || !state.seriesMissing;
    const jobs = [call("usage", {}), call("status", {})];
    if (wantsSeries) jobs.push(call("series", { window: seriesWindowFor(state.win), bins: SERIES_BINS }));
    const settled = await Promise.allSettled(jobs);
    if (state.closed || attempt !== state.attempt) return;
    state.inFlight = false;
    const at = (index) => {
      const result = settled[index];
      if (result.status === "fulfilled") return result.value || {};
      return { ok: false, status: 0, error: String((result.reason && result.reason.message) || result.reason) };
    };
    const usageCall = at(0);
    const liveCall = at(1);
    const seriesCall = wantsSeries ? at(2) : null;
    const report = payload(usageCall);
    const live = payload(liveCall);
    const series = seriesCall ? payload(seriesCall) : null;

    // Remember that this proxy lacks the series method before any early return, so a
    // failing refresh cannot make the timer re-ask for it every cycle.
    if (seriesCall) state.seriesMissing = !(seriesCall.ok && series && Array.isArray(series.bins));

    const hasUsage = usageCall.ok && report && report.windows;
    const hasStatus = liveCall.ok && live && Array.isArray(live.accounts);
    if (hasStatus) state.statusReport = live;
    if (hasUsage) state.usage = report;
    if (!state.usage && !state.statusReport) {
      state.status = "error";
      state.error = `The proxy answered ${reasonOf(usageCall)}. Check that codex-proxy is running, then retry.`;
      bump();
      return;
    }
    if (!state.usage) state.usage = { windows: {} };
    state.error = !hasStatus || !hasUsage ? "Refresh failed. Showing last available data." : "";
    if (!state.seriesMissing) {
      state.series = series;
      state.seriesWindow = seriesWindowFor(state.win);
    }
    state.status = "ready";
    state.updated = Date.now();
    bump();
  }
  env.reload = () => spawn(() => refresh(true));

  env.cancelFastMode = () => {
    state.confirmFastMode = false;
    bump();
  };
  env.setFastMode = (enabled, promo, confirmed = false) => spawn(async () => {
    if (state.savingFastMode || state.closed) return;
    if (confirmed && !state.confirmFastMode) return;
    if (enabled && !promo && !confirmed) {
      state.confirmFastMode = true;
      bump();
      return;
    }
    const allowExtraUsage = enabled && !promo && confirmed;
    state.confirmFastMode = false;
    state.savingFastMode = true;
    bump();
    try {
      const response = await env.Server.RpcAsync("codex.panel", "setFastMode", { enabled, allowExtraUsage });
      const out = payload(response);
      if (!response.ok || !out || !out.ok || out.fastMode !== enabled) {
        throw new Error((out && out.message) || reasonOf(response));
      }
      if (state.statusReport) state.statusReport = { ...state.statusReport, fastMode: enabled };
    } catch (e) {
      const toast = env.Toast;
      const show = toast && (toast.Show || toast.ShowAsync);
      if (typeof show === "function") show.call(toast, { title: `Could not change Fast mode: ${e.message || e}`, variant: "error" });
    } finally {
      state.savingFastMode = false;
      if (!state.closed) {
        bump();
        await refresh(true);
      }
    }
  });

  // "Add account": asks the server to cache the current login and start
  // `codex login` for another ChatGPT account, then refreshes the tab.
  env.addAccount = () => spawn(async () => {
    let out = null;
    try {
      if (env.Server && typeof env.Server.RpcAsync === "function") {
        out = payload(await env.Server.RpcAsync("codex.panel", "addAccount", {}));
      }
    } catch (e) {
      out = { ok: false, message: `Could not add account: ${String((e && e.message) || e)}` };
    }
    const msg = (out && out.message) || (out && out.ok === false ? "Could not add account" : "Codex login started");
    try {
      const toast = env.Toast;
      const show = toast && (toast.Show || toast.ShowAsync);
      if (typeof show === "function") show.call(toast, { title: msg, variant: out && out.ok === false ? "error" : "info" });
    } catch {}
    await refresh(true);
  });

  // "ChatGPT login": the ChatGPT sign-in for one unconfirmed account, so its
  // real 5h/Weekly plan quota can be read (no Codex install needed).
  env.codexLoginAccount = (accountID) => spawn(async () => {
    let out = null;
    try {
      if (env.Server && typeof env.Server.RpcAsync === "function") {
        out = payload(await env.Server.RpcAsync("codex.panel", "codexLogin", { account: accountID }));
      }
    } catch (e) {
      out = { ok: false, message: `Could not start ChatGPT login: ${String((e && e.message) || e)}` };
    }
    const msg = (out && out.message) || (out && out.ok === false ? "Could not start ChatGPT login" : "ChatGPT login started");
    try {
      const toast = env.Toast;
      const show = toast && (toast.Show || toast.ShowAsync);
      if (typeof show === "function") show.call(toast, { title: msg, variant: out && out.ok === false ? "error" : "info" });
    } catch {}
    await refresh(true);
  });

  // "Cookie": opens the local page for pasting the cookie of a chatgpt.com tab
  // signed in as an account whose own sign-in cannot read usage.
  env.openCookiePage = (accountID) => spawn(async () => {
    let out = null;
    try {
      if (env.Server && typeof env.Server.RpcAsync === "function") {
        out = payload(await env.Server.RpcAsync("codex.panel", "openCookiePage", { account: accountID }));
      }
    } catch (e) {
      out = { ok: false, message: `Could not open the cookie page: ${String((e && e.message) || e)}` };
    }
    const msg = (out && out.message) || (out && out.ok === false ? "Could not open the cookie page" : "Cookie page opened");
    try {
      const toast = env.Toast;
      const show = toast && (toast.Show || toast.ShowAsync);
      if (typeof show === "function") show.call(toast, { title: msg, variant: out && out.ok === false ? "error" : "info" });
    } catch {}
  });

  // "Logout": removes one identity (OpenCode OAuth credentials are revoked and
  // deleted through OpenCode's API; file identities are removed from disk).
  env.logoutAccount = (accountID) => spawn(async () => {
    let out = null;
    try {
      if (env.Server && typeof env.Server.RpcAsync === "function") {
        out = payload(await env.Server.RpcAsync("codex.panel", "logoutAccount", { account: accountID }));
      }
    } catch (e) {
      out = { ok: false, message: `Could not log out: ${String((e && e.message) || e)}` };
    }
    const msg = (out && out.message) || (out && out.ok === false ? "Could not log out" : "Logged out");
    try {
      const toast = env.Toast;
      const show = toast && (toast.Show || toast.ShowAsync);
      if (typeof show === "function") show.call(toast, { title: msg, variant: out && out.ok === false ? "error" : "info" });
    } catch {}
    await refresh(true);
  });

  // "Set active": preferred identity for new sessions (and live sessions are repinned).
  env.setActiveAccount = (accountID) => spawn(async () => {
    let out = null;
    try {
      if (env.Server && typeof env.Server.RpcAsync === "function") {
        out = payload(await env.Server.RpcAsync("codex.panel", "setActiveAccount", { account: accountID }));
      }
    } catch (e) {
      out = { ok: false, message: `Could not set active account: ${String((e && e.message) || e)}` };
    }
    const msg = (out && out.message) || (out && out.ok === false ? "Could not set active account" : "Active account set");
    try {
      const toast = env.Toast;
      const show = toast && (toast.Show || toast.ShowAsync);
      if (typeof show === "function") show.call(toast, { title: msg, variant: out && out.ok === false ? "error" : "info" });
    } catch {}
    await refresh(true);
  });

  let timer = null;
  const stopTimer = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
  const startTimer = () => {
    if (timer !== null) return;
    timer = setInterval(() => {
      if (state.closed) return stopTimer();
      if (state.active && !state.inFlight) spawn(() => refresh(false));
    }, REFRESH_MS);
    try {
      if (timer && typeof timer.unref === "function") timer.unref();
    } catch {}
  };

  env.onRender = (props) => {
    if (state.closed) {
      state.closed = false;
      state.status = "loading";
    }
    state.active = props.active !== false;
    startTimer();
    if (state.status === "loading" && !state.inFlight) spawn(() => refresh(false));
    else if (state.status === "ready" && state.active && !state.inFlight && Date.now() - state.updated >= REFRESH_MS) spawn(() => refresh(false));
  };

  ctx.BindHotState(
    () => ({ win: state.win, timeMode: state.timeMode }),
    (saved) => {
      if (!saved || typeof saved !== "object") return;
      if (WINDOWS.includes(saved.win)) state.win = saved.win;
      if (TIME_MODES.includes(saved.timeMode)) state.timeMode = saved.timeMode;
    },
  );

  let page = null;
  const loadPage = () => page || (page = require("./panel.js"));

  env.panel = ctx.AddPanel({
    id: "main",
    title: "Codex",
    description: "ChatGPT/Codex proxy usage: tokens by model, usage over time, cached identities and quota",
    icon: "window-analytics",
    render: (view, props) => loadPage().render(env, view, props),
    onClose: () => {
      state.closed = true;
      state.confirmFastMode = false;
      state.active = false;
      stopTimer();
    },
  });

  ctx.AddCommand({
    id: "open",
    title: "Codex: Show usage",
    run: () => {
      if (env.Layout) env.Layout.OpenPanel("main");
    },
  });
});
