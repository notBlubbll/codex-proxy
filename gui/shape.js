// Turns the proxy's payloads into what the tab draws. Pure: no UI, no clock of
// its own, and every missing field is treated as zero so a half-loaded report
// renders a quiet page instead of throwing.
const { fmtTokens, fmtCost, displayName, familyOf } = require("./format");

const ZERO = Object.freeze({
  requests: 0, input: 0, output: 0, reasoning: 0, cached: 0, cacheWrite: 0, total: 0, cost: 0,
  cachedPct: 0, avgMs: 0, ttftMs: 0, ttftN: 0, msSum: 0, ttftSum: 0,
});

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

// One usage stat block (a window total or a model's row) with every field numeric.
function statOf(value) {
  const out = {};
  for (const key of Object.keys(ZERO)) out[key] = num(value && value[key]);
  out.cachedPct = value && value.cachedPct != null
    ? num(value.cachedPct)
    : (out.input > 0 ? (out.cached / out.input) * 100 : 0);
  out.ttftN = (value && Number.isFinite(Number(value.ttftN)) ? Number(value.ttftN) : 0) || (out.ttftMs > 0 ? 1 : 0);
  return out;
}

const STRIP_LABELS = { "24u": "Midnight", "24h": "24h ago", "7d": "7d ago", "30d": "30d ago" };

function quotaWindowLabel(minutes, fallback) {
  const m = num(minutes);
  if (m === 300) return "5-hour";
  if (m === 10080) return "Weekly";
  if (m === 60) return "This minute";
  if (m > 0) return m % 1440 === 0 ? `${m / 1440}-day window` : m % 60 === 0 ? `${m / 60}-hour window` : `${m}-minute window`;
  return fallback;
}

// Codex identities from /status: label, plan, source kind, quota windows, cooldown.
// Each quota window becomes a Prism-style usage bar row in the Accounts section.
function accountRows(status, now) {
  const list = status && Array.isArray(status.accounts) ? status.accounts : [];
  const at = num(now) || Date.now();
  return list.map((a, index) => {
    const q = (a && a.quota) || {};
    const primary = q.primaryUsedPercent != null ? num(q.primaryUsedPercent) : null;
    const secondary = q.secondaryUsedPercent != null ? num(q.secondaryUsedPercent) : null;
    const primaryResetAt = q.primaryResetAt != null ? num(q.primaryResetAt) : 0;
    const secondaryResetAt = q.secondaryResetAt != null ? num(q.secondaryResetAt) : 0;
    const local = (a && a.localUsage) || {};
    const confirmed = !(a && a.confirmed === false);
    // Unconfirmed accounts (no Codex login): plan quota is unavailable; keep the
    // local token counts so the row tooltip can still show local usage.
    const localWindow = (id, label, tokens) => ({
      id, label, pct: null, tokens: num(tokens), resetAt: 0, resetSec: 0, local: true, unavailable: !confirmed,
    });
    const windows = [];
    if (primary != null) {
      windows.push({
        id: "fiveHour",
        label: quotaWindowLabel(q.primaryWindowMinutes, "5-hour"),
        pct: primary,
        resetAt: primaryResetAt,
        resetSec: primaryResetAt > 0 ? Math.max(0, Math.round((primaryResetAt - at) / 1000)) : 0,
      });
    } else {
      windows.push(localWindow("fiveHour", "5-hour", local.tokens5h));
    }
    if (secondary != null) {
      windows.push({
        id: "week",
        label: quotaWindowLabel(q.secondaryWindowMinutes, "Weekly"),
        pct: secondary,
        resetAt: secondaryResetAt,
        resetSec: secondaryResetAt > 0 ? Math.max(0, Math.round((secondaryResetAt - at) / 1000)) : 0,
      });
    } else {
      windows.push(localWindow("week", "Weekly", local.tokens7d));
    }
    // OpenAI's API still reports ChatGPT Business workspaces as plan_type
    // "team" (the old name); show it as "business" in the dashboard.
    const rawPlan = String((a && a.plan) || q.planType || "");
    const plan = rawPlan === "team" ? "business" : rawPlan;
    return {
      id: String((a && a.id) || ""),
      ordinal: index + 1,
      label: String((a && a.label) || (a && a.id) || "account"),
      email: String((a && a.email) || ""),
      fullLabel: String((a && a.fullLabel) || (a && a.email) || (a && a.label) || (a && a.id) || "account"),
      plan,
      source: String((a && a.source) || ""),
      kind: (a && a.sourceKind) || ((a && a.primary) ? "codex-login" : (a && a.cached) ? "cached-identity" : "file"),
      primary: !!(a && a.primary),
      cached: !!(a && a.cached),
      active: !!(a && a.active),
      opencode: !!(a && a.opencode),
      confirmed,
      needsLogin: !!(a && a.needsLogin),
      needsLoginReason: (a && a.needsLoginReason) || "",
      cooling: !!(a && a.cooling),
      cooldownUntil: num(a && a.cooldownUntil),
      cooldownReason: (a && a.cooldownReason) || "",
      liveSessions: num(a && a.liveSessions),
      primaryUsed: primary,
      secondaryUsed: secondary,
      primaryResetAt,
      secondaryResetAt,
      activeLimit: q.activeLimit || "",
      quotaUpdatedAt: q.updatedAt != null ? num(q.updatedAt) : 0,
      windows,
    };
  });
}

// The newest few upstream failures recorded by the proxy (newest first).
function errorRows(status, limit = 5) {
  const list = status && Array.isArray(status.recentErrors) ? status.recentErrors : [];
  return list.slice(0, limit).map((e) => ({
    at: num(e && e.at),
    kind: String((e && e.kind) || "error"),
    status: e && Number.isFinite(e.status) ? e.status : null,
    model: e && e.model ? displayName(e.model) : "",
    detail: String((e && e.detail) || "").slice(0, 160),
  }));
}

// Folds the proxy's bins into `cols` columns, summing one field and keeping each
// column's token-dominant model for its colour.
function groupBins(bins, cols, mode) {
  const n = bins.length;
  const count = Math.max(1, Math.min(cols, n));
  const list = [];
  let peak = 0;
  for (let b = 0; b < count; b++) {
    const s0 = Math.floor((b / count) * n);
    const s1 = Math.min(n, Math.max(s0 + 1, Math.floor(((b + 1) / count) * n)));
    let value = 0;
    let top = null;
    let topTokens = -1;
    const byModel = Object.create(null);
    for (let i = s0; i < s1; i++) {
      const bin = bins[i] || {};
      value += num(mode === "cost" ? bin.cost : mode === "requests" ? bin.requests : bin.tokens);
      if (bin.model) {
        byModel[bin.model] = (byModel[bin.model] || 0) + num(bin.tokens);
        if (byModel[bin.model] > topTokens) { topTokens = byModel[bin.model]; top = bin.model; }
      }
    }
    value = +value.toFixed(6);
    if (value > peak) peak = value;
    list.push({ value, family: top ? familyOf(top) : "other" });
  }
  let total = 0;
  for (const item of list) {
    total += item.value;
    item.h = peak > 0 ? Math.max(0, item.value / peak) : 0;
  }
  return { list, peak, total: +total.toFixed(6) };
}

function amount(mode, value) {
  if (mode === "cost") return fmtCost(value);
  if (mode === "requests") return `${Math.round(value)} request${Math.round(value) === 1 ? "" : "s"}`;
  return fmtTokens(value);
}

function binsOf(series, win, timeMode, cols) {
  const seriesWindow = win === "all" ? "30d" : win;
  const out = { available: false, window: seriesWindow, cols: Math.max(1, num(cols) || 1), list: [], leftText: STRIP_LABELS[seriesWindow] || "", midText: "", rightText: "" };
  if (!series || !Array.isArray(series.bins) || series.bins.length === 0) return out;
  const grouped = groupBins(series.bins, out.cols, timeMode === "cost" ? "cost" : timeMode === "requests" ? "requests" : "tokens");
  out.available = true;
  out.list = grouped.list;
  out.cols = grouped.list.length;
  out.midText = grouped.peak > 0 ? `peak ${amount(timeMode, grouped.peak)}` : "";
  out.rightText = grouped.total > 0 ? `total ${amount(timeMode, grouped.total)}` : "";
  return out;
}

// The identity whose quota drives the top-of-tab blocks and header ring: the live
// Codex login when it has quota data, otherwise the first identity that does.
function quotaSource(accounts) {
  // The top 5-hour / Weekly blocks always follow the active account (with a
  // placeholder when its quota is not known yet), then the live login, then any
  // identity that has quota data.
  const active = accounts.find((a) => a.active);
  if (active) return active;
  const withQuota = accounts.filter((a) => a.windows.length > 0);
  return withQuota.find((a) => a.primary) || withQuota[0] || accounts.find((a) => a.primary) || accounts[0] || null;
}

// Header hero: like Prism's plan-quota ring, lead with the highest quota window
// of the live Codex login (or the first identity that has quota data).
function heroOf(totals, pick) {
  const hero = { pct: null, window: null, label: null, resetSec: 0, text: fmtTokens(totals.input + totals.output), requests: totals.requests, cachePct: totals.cachedPct };
  if (pick) {
    for (const w of pick.windows) {
      if (hero.pct == null || w.pct > hero.pct) {
        hero.pct = w.pct;
        hero.window = w.id;
        hero.label = w.label;
        hero.resetSec = w.resetSec;
      }
    }
  }
  return hero;
}

function buildView({ usage, status, series, win = "24h", timeMode = "tokens", cols = 36, now = Date.now() } = {}) {
  const u = usage && typeof usage === "object" ? usage : {};
  const stat = ((u.windows || {})[win]) || null;
  const totals = statOf(stat);
  const modelMap = (stat && stat.perModel) || ((u.models || {})[win]) || {};
  const rows = [];
  let sum = 0;
  for (const [id, value] of Object.entries(modelMap)) {
    const st = statOf(value);
    const tokens = st.input + st.output;
    if (tokens <= 0 && st.requests <= 0) continue;
    sum += tokens;
    rows.push({
      id,
      name: displayName(id),
      family: familyOf(id),
      tokens,
      requests: st.requests,
      input: st.input,
      output: st.output,
      reasoning: st.reasoning,
      cached: st.cached,
      uncached: Math.max(0, st.input - st.cached),
      cachedPct: st.cachedPct,
      cost: st.cost,
      avgMs: st.avgMs,
      ttftMs: st.ttftMs,
      ttftN: st.ttftN,
      share: 0,
    });
  }
  rows.sort((a, b) => b.tokens - a.tokens || (a.id < b.id ? -1 : 1));
  for (const r of rows) r.share = sum > 0 ? r.tokens / sum : 0;

  const rail = rows.filter((r) => r.share >= 0.0025).map((r) => ({ id: r.id, family: r.family, value: r.tokens, share: r.share }));

  // Tiles: each model with at least a 1.8% share, the rest folded into one tile.
  const tileItems = [];
  let rest = 0;
  for (const r of rows) {
    if (r.share >= 0.018) tileItems.push({ id: r.id, label: r.name, family: r.family, value: r.tokens, share: r.share });
    else rest += r.tokens;
  }
  if (rest > 0) tileItems.push({ id: "__other", label: "Other models", family: "other", value: rest, share: sum > 0 ? rest / sum : 0 });

  const bins = binsOf(series, win, timeMode, cols);
  const accounts = accountRows(status, now);
  const pick = quotaSource(accounts) || accounts.find((a) => a.active) || accounts[0] || null;
  // Top blocks show the active account's 5-hour and weekly windows with a neutral
  // identity label (acc1, acc2, …), never the account email. When no quota has been
  // observed yet the two blocks still render with a dash placeholder.
  const windowsForPick = pick
    ? (pick.windows.length ? pick.windows : [
        { id: "fiveHour", label: "5-hour", pct: null, resetAt: 0, resetSec: 0 },
        { id: "week", label: "Weekly", pct: null, resetAt: 0, resetSec: 0 },
      ])
    : [];
  const quotaUnavailable = !!(pick && pick.confirmed === false);
  const quotaBlocks = pick && !quotaUnavailable ? windowsForPick.map((w) => ({ ...w, account: `acc${pick.ordinal}`, primary: pick.primary })) : [];
  return {
    win,
    now: num(now),
    totals,
    hero: heroOf(totals, pick),
    rail,
    tileItems,
    rows,
    bins,
    seriesWindow: bins.window,
    quotaBlocks,
    quotaUnavailable,
    quotaAccount: pick ? `acc${pick.ordinal}` : null,
    accounts,
    errors: errorRows(status),
  };
}

module.exports = { buildView };
