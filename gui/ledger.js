// The row sections of the tab: "Models" (one row per model, expanding into the
// figures), "Accounts" (cached identities + live Codex login with quota) and
// "Recent errors" (the newest upstream failures /status records). Rows follow the
// layout of OpenCode's Context page ledger.
const ui = require("@opencode/ui");
const fmt = require("./format");
const { LINE, LINE_MED, MICRO, TINY, FAMILY_ICON, compact, rText } = require("./shared");

const VISIBLE_ROWS = 6;

// The Accounts card shows up to six rows and scrolls the rest natively. Row
// heights mirror the row layout in buildAccounts so the cap follows wrapping.
const ACCOUNT_ROWS_VISIBLE = 6;
const ACCOUNT_SEPARATOR_H = 0.5;
const ACCOUNT_ROW_PY = 6;
const ACCOUNT_ROW_GAP = 3;
const ACCOUNT_ACTIONS_H = 20;
const ACCOUNT_QUOTA_H = 20;
const ACCOUNT_EMPTY_H = 28;

function accountRowHeight(a, besideDetails) {
  const labelH = MICRO.lineHeight + (a.confirmed === false ? 1 + TINY.lineHeight : 0);
  const detailsH = labelH + ACCOUNT_ROW_GAP + ACCOUNT_QUOTA_H;
  const contentH = besideDetails
    ? Math.max(detailsH, ACCOUNT_ACTIONS_H)
    : detailsH + ACCOUNT_ROW_GAP + ACCOUNT_ACTIONS_H;
  return ACCOUNT_ROW_PY * 2 + contentH;
}

// Cap the list at its first four rows; short lists keep their natural height.
function accountListMaxHeight(rowHeights) {
  const shown = rowHeights.slice(0, ACCOUNT_ROWS_VISIBLE);
  if (!shown.length) return ACCOUNT_EMPTY_H;
  return shown.reduce((sum, h) => sum + h, 0) + (shown.length - 1) * ACCOUNT_SEPARATOR_H;
}

function barWidth(innerW) {
  return Math.max(44, Math.min(116, Math.round(innerW * (innerW >= 420 ? 0.22 : 0.16))));
}

// A thin track with a filled part, the way the Context page draws a share.
function miniBar(barW, fw, fill, opacity) {
  return ui.box({ w: barW, h: 3, radius: 1.5, fill: "surface-3", shrink: false }, fw > 0 ? [
    ui.box({ w: Math.min(barW, Math.max(2, fw)), h: 3, radius: 1.5, fill, opacity }),
  ] : []);
}

function notify(env, message) {
  try {
    const toast = env.Toast;
    const show = toast && (toast.Show || toast.ShowAsync);
    if (typeof show === "function") show.call(toast, { title: message, variant: "info" });
  } catch {}
}

function switchModel(env, row) {
  try {
    env.Composer.SetModel("codex", row.id);
    notify(env, `Switched this session to ${row.name}`);
  } catch {
    notify(env, `${row.name} isn't available right now`);
  }
}

function plural(n, word) {
  return `${Math.round(n)} ${word}${Math.round(n) === 1 ? "" : "s"}`;
}

function setFocus(env, id, ev) {
  const state = env.state;
  if (ev && ev.entered) {
    if (state.focus !== id) { state.focus = id; env.refresh(); }
  } else if (state.focus === id) {
    state.focus = null;
    env.refresh();
  }
}

function details(env, view, row, last) {
  const lines = [
    `${plural(row.requests, "request")} · ${fmt.fmtCost(row.cost)} · avg ${fmt.fmtMs(row.avgMs)}`,
    `Input ${fmt.fmtTokens(row.input)} · ${fmt.fmtPct(row.cachedPct)} cached · ${fmt.fmtTokens(row.uncached)} uncached`,
    `Output ${fmt.fmtTokens(row.output)}${row.reasoning > 0 ? ` · reasoning ${fmt.fmtTokens(row.reasoning)}` : ""} · first token ${row.ttftN > 0 && row.ttftMs > 0 ? fmt.fmtMs(row.ttftMs) : "—"}`,
  ];
  const switchLabel = `Switch this session to ${row.name}`;
  return ui.col(
    { key: `row-x-${row.id}`, w: "full", py: 7, gap: 3, fill: "surface-1", corners: last ? [0, 0, 5.5, 5.5] : undefined },
    lines.map((text, i) => ui.row({ key: `row-x-${row.id}-${i}`, w: "full", pl: 33, pr: 12 }, [
      ui.text(text, { ...MICRO, color: "text-muted", wrap: true, shrink: true, minW: 0 }),
    ])).concat([
      ui.row(
        { key: `row-switch-${row.id}`, role: "button", label: switchLabel, w: "full", h: 24, pl: 33, pr: 12, gap: 6, align: "center", hover: "surface-hover", press: "surface-press", hoverTransition: 0.14, onPress: view.Handler(() => switchModel(env, row)) },
        [
          ui.icon("square-arrow-top-right", { size: 12, color: "icon-weak" }),
          ui.text(switchLabel, { ...MICRO, color: "text-interactive", noWrap: true }),
        ],
      ),
    ]),
  );
}

function buildModels(env, view, pal, v, innerW) {
  const state = env.state;
  const focus = state.selected || state.focus;
  const barW = barWidth(innerW);
  const expanded = state.showAll || v.rows.slice(VISIBLE_ROWS).some(row => row.id === state.selected);
  const visible = expanded ? v.rows : v.rows.slice(0, VISIBLE_ROWS);
  const rows = [];

  visible.forEach((row, index) => {
    const first = index === 0;
    const selected = state.selected === row.id;
    const last = index === visible.length - 1 && !selected;
    const lit = !focus || focus === row.id;
    const corners = first && last ? [5.5, 5.5, 5.5, 5.5] : first ? [5.5, 5.5, 0, 0] : last ? [0, 0, 5.5, 5.5] : undefined;
    const cat = pal.family(row.family);
    const fw = Math.round(Math.max(0, Math.min(1, row.share)) * barW);
    const help = `${row.name} · ${fmt.fmtTokens(row.tokens)} tokens (${fmt.fmtPct(row.share * 100)}) · ${plural(row.requests, "request")} · ${fmt.fmtCost(row.cost)} · avg ${fmt.fmtMs(row.avgMs)}`;
    rows.push(ui.frame(
      {
        key: `row-${row.id}`,
        role: "button",
        label: row.name,
        w: "full",
        h: 28,
        corners,
        fill: selected ? "surface-1" : lit && focus ? "surface-hover" : undefined,
        hover: "surface-hover",
        press: "surface-press",
        hoverTransition: 0.18,
        help,
        onHover: view.Handler((ev) => setFocus(env, row.id, ev)),
        onPress: view.Handler(() => {
          state.selected = selected ? null : row.id;
          env.refresh();
        }),
      },
      compact([
        !first && ui.box({ pin: { left: 0, right: 0, top: 0 }, h: 0.5, fill: "border-weak" }),
        ui.row({ pin: { left: 0, right: 0, top: 0, bottom: 0 }, px: 12, gap: 8, align: "center" }, compact([
          ui.icon(FAMILY_ICON[row.family] || "cube", { size: 13, color: selected || (lit && focus) ? "text-chrome" : cat.iconHex, opacity: lit ? 1 : 0.5 }),
          ui.text(row.name, { ...(selected ? LINE_MED : LINE), color: "text-chrome", truncate: true, shrink: true, minW: 0, grow: 1 }),
          miniBar(barW, fw, lit && focus ? "surface-inverse" : cat.dotHex, lit ? 1 : 0.4),
          rText(fmt.fmtTokens(row.tokens), 46, { ...LINE_MED, tabular: true, color: "text-chrome", noWrap: true }),
          rText(fmt.fmtPct(row.share * 100), 38, { ...MICRO, tabular: true, color: "text-faint", noWrap: true }),
        ])),
      ]),
    ));
    if (selected) rows.push(details(env, view, row, index === visible.length - 1));
  });

  if (!expanded && v.rows.length > VISIBLE_ROWS) {
    const label = `Show all ${v.rows.length} models`;
    rows.push(ui.row(
      { key: "rows-more", role: "button", label, w: "full", h: 24, px: 12, align: "center", hover: "surface-hover", press: "surface-press", hoverTransition: 0.14, onPress: view.Handler(() => { state.showAll = true; env.refresh(); }) },
      [ui.text(label, { ...MICRO, color: "text-faint" })],
    ));
  }

  return ui.col({ w: "full", radius: 6, fill: "bg-base", border: "border-base", borderWidth: 0.5, pad: 0.5 }, rows);
}

function accountStatus(a) {
  if (a.needsLogin) return "login needed";
  if (a.cooling) return a.cooldownUntil ? `cooling ${fmt.fmtCountdown((a.cooldownUntil - Date.now()) / 1000)}` : "cooling";
  if (a.liveSessions > 0) return `${a.liveSessions} live`;
  if (a.active) return "active";
  return "idle";
}

// Days left on the plan's current offer, shown right after the status word.
function offerText(a) {
  const left = a.offer ? Number(a.offer.endsAt) - Date.now() : 0;
  if (!(left > 0)) return null;
  const days = Math.floor(left / 86400_000);
  const hours = Math.floor((left % 86400_000) / 3600_000);
  return { text: `ends in ${days}d ${hours}h`, soon: days < 3 };
}

function accountHelp(a) {
  const bits = [a.email || a.fullLabel || a.label];
  if (a.plan) bits.push(`plan ${a.plan}`);
  bits.push(a.opencode ? "OpenCode ChatGPT OAuth" : a.primary ? "live Codex login" : a.cached ? "cached identity" : a.source || "file");
  if (a.confirmed === false) {
    bits.push("unconfirmed — usage not visible until ChatGPT sign-in");
    const w5 = a.windows.find((w) => w.id === "fiveHour");
    const wk = a.windows.find((w) => w.id === "week");
    if (w5) bits.push(`local 5h ${fmt.fmtTokens(w5.tokens || 0)} tokens`);
    if (wk) bits.push(`local 7d ${fmt.fmtTokens(wk.tokens || 0)} tokens`);
  }
  if (a.primaryUsed != null) bits.push(`5h window ${Math.round(a.primaryUsed)}% used`);
  if (a.secondaryUsed != null) bits.push(`weekly window ${Math.round(a.secondaryUsed)}% used`);
  if (a.primaryResetAt) bits.push(`5h resets in ${fmt.fmtCountdown((a.primaryResetAt - Date.now()) / 1000)}`);
  if (a.secondaryResetAt) bits.push(`weekly resets in ${fmt.fmtCountdown((a.secondaryResetAt - Date.now()) / 1000)}`);
  if (a.needsLogin && a.needsLoginReason) bits.push(a.needsLoginReason);
  bits.push(accountStatus(a));
  return bits.join(" · ");
}

// One combined quota card with independent 5-hour and weekly averages.
function buildQuotaBlocks(env, view, pal, v, innerW) {
  if (v.quotaUnavailable) {
    return ui.col(
      { key: "quota-unavailable", w: "full", px: 10, py: 8, gap: 2, radius: 6, fill: "bg-base", border: "border-base", borderWidth: 0.5 },
      [
        ui.row({ w: "full", gap: 6, align: "center" }, compact([
          ui.icon("clock", { size: 13, color: "icon-weak" }),
          ui.text("Usage not visible until ChatGPT sign-in", { ...LINE, color: "text-chrome", truncate: true, shrink: true, minW: 0, grow: 1 }),
        ])),
        ui.text("Choose ChatGPT login in Accounts to see plan quota.", { ...TINY, color: "text-faint", wrap: true }),
      ],
    );
  }
  if (!v.quotaBlocks || v.quotaBlocks.length === 0) return null;
  const blockW = Math.floor((innerW - 42) / 2);
  const blocks = v.quotaBlocks.map((w) => {
    const has = w.pct != null;
    const pct = has ? w.pct : 0;
    const fill = pct >= 100 ? "status-danger" : pct >= 80 ? "status-warning" : "text-muted";
    const count = `${w.count} ${w.count === 1 ? "account" : "accounts"}`;
    const reset = w.resetSec > 0 ? `next reset in ${fmt.fmtCountdown(w.resetSec)}` : "";
    const sub = !has ? "No quota data yet" : reset && blockW < 165 ? reset : [count, reset].filter(Boolean).join(" · ");
    const help = has
      ? `${w.label} average: ${fmt.fmtPct2(pct)} used across ${w.count} of ${v.accounts.length} accounts with readings${reset ? ` · ${reset}` : ""}.`
      : `${w.label}: no quota data yet`;
    return ui.col(
      { key: `quota-block-${w.id}`, w: blockW, gap: 5, help },
      [
        ui.row({ w: "full", gap: 6, align: "center" }, [
          ui.icon("clock", { size: 13, color: pct >= 80 ? fill : "icon-weak" }),
          ui.text(w.label, { ...LINE, color: "text-chrome", truncate: true, shrink: true, minW: 0, grow: 1 }),
          ui.text(has ? fmt.fmtPct(pct) : "—", { size: 16, weight: "medium", lineHeight: 20, tracking: -0.04, tabular: true, color: "text-chrome", noWrap: true }),
        ]),
        miniBar(blockW, Math.round(pct * blockW / 100), fill, has ? 1 : 0.35),
        ui.text(sub, { ...TINY, tabular: true, color: "text-faint", truncate: true, shrink: true, minW: 0 }),
      ],
    );
  });
  return ui.row({ key: "quota-blocks", w: "full", px: 10, py: 8, gap: 10, align: "center", radius: 6, fill: "bg-base", border: "border-base", borderWidth: 0.5 }, [
    blocks[0], ui.box({ w: 1, h: 44, fill: "border-base" }), blocks[1],
  ]);
}

// A compact inline usage bar for one account row: "5h" / "Wk" label, small
// threshold-coloured track, percentage. Mirrors the top-of-tab Prism blocks.
function accountInlineBar(key, label, w, barW) {
  const has = !!(w && w.pct != null);
  const local = !has && !!(w && w.tokens != null);
  const pct = has ? Math.max(0, Math.min(100, Number(w.pct) || 0)) : 0;
  const tokens = local ? Number(w.tokens) || 0 : 0;
  const frac = has ? pct / 100 : local ? Math.min(1, tokens / 1_000_000) : 0;
  const fill = pct >= 100 ? "status-danger" : pct >= 80 ? "status-warning" : "text-muted";
  const resetText = has && w.resetSec > 0 ? ` · resets in ${fmt.fmtCountdown(w.resetSec)}` : "";
  const help = has
    ? `${w.label} quota: ${fmt.fmtPct(pct)} used${resetText}`
    : local
      ? `${w.label}: ${fmt.fmtTokens(tokens)} local tokens used in the last ${label === "5h" ? "5 hours" : "7 days"} (plan quota not available yet)`
      : `${label}: quota appears after the first request`;
  return ui.row({ key, shrink: false, gap: 4, align: "center", help }, [
    ui.text(label, { ...TINY, tabular: true, color: "text-faint", noWrap: true }),
    miniBar(barW, Math.round(frac * barW), fill, has || local ? 1 : 0.35),
    rText(has ? fmt.fmtPct(pct) : local ? fmt.fmtTokens(tokens) : "—", 30, { ...TINY, tabular: true, color: has || local ? "text-muted" : "text-faint", noWrap: true }),
  ]);
}

function buildAccounts(env, view, pal, v, innerW, edit = false) {
  const rows = [];
  const rowHeights = [];
  let renderAccount = null;
  if (!v.accounts.length) {
    rows.push(ui.row({ key: "accounts-none", w: "full", h: ACCOUNT_EMPTY_H, px: 12, align: "center" }, [
      ui.text("No Codex identities loaded. Log in with Codex (creates ~/.codex/auth.json).", { ...MICRO, color: "text-faint" }),
    ]));
  } else {
    const inlineActions = innerW >= 380;
    const barW = Math.max(18, Math.min(76, Math.round(innerW * 0.11),
      Math.floor((innerW - (inlineActions ? 316 : 168)) / 2)));
    // Built inside the list's renderRow: the host rejects nodes reused from an earlier render.
    renderAccount = (index) => {
      const a = v.accounts[index];
      const bad = a.needsLogin || a.cooling;
      const busy = a.liveSessions > 0 && !bad;
      const w5 = a.windows.find((w) => w.id === "fiveHour");
      const wk = a.windows.find((w) => w.id === "week");
      const tag = a.primary ? "live" : a.opencode ? "oauth" : a.cached ? "cached" : (a.source || "file");
      const unconfirmed = a.confirmed === false ? "unconfirmed" : null;
      const localNote = a.confirmed === false
        ? `local ${fmt.fmtTokens(w5 ? w5.tokens : 0)} 5h · ${fmt.fmtTokens(wk ? wk.tokens : 0)} 7d`
        : null;
      const displayLabel = `acc${a.ordinal}`;
      const sub = [a.plan, tag, unconfirmed, accountStatus(a)].filter(Boolean).join(" · ");
      const offer = offerText(a);
      const hoverLabel = a.email || a.fullLabel || a.label;
      const codexLoginBtn = a.confirmed === false
        ? ui.row(
            { key: `account-codex-login-${a.id}`, role: "button", label: `ChatGPT login ${displayLabel}`, h: 20, px: 7, center: true, radius: 4, fill: "surface-2", hover: "surface-hover", press: "surface-press", hoverTransition: 0.14, help: `Sign ${displayLabel} (${hoverLabel}) in with ChatGPT to enable 5-hour and Weekly plan quota`, onPress: view.Handler(() => { if (env.codexLoginAccount) env.codexLoginAccount(a.id); }) },
            [ui.text("ChatGPT login", { ...MICRO, color: "text-chrome", noWrap: true })],
          )
        : null;
      // A cookie copied from a signed-in chatgpt.com tab reads usage for an
      // account whose sign-in chatgpt.com rejects. The button only returns once
      // the saved token has expired, or usage is unreadable again.
      const cookieExpired = !!a.browserExpiresAt && a.browserExpiresAt <= Date.now();
      const cookieBtn = a.confirmed === false || cookieExpired
        ? ui.row(
            { key: `account-cookie-${a.id}`, role: "button", label: a.browserCookie ? "Update browser cookie" : "Use a browser cookie", h: 20, px: 7, center: true, radius: 4, fill: "surface-2", hover: "surface-hover", press: "surface-press", hoverTransition: 0.14, help: a.browserCookie ? "Replace the saved chatgpt.com cookie for this account" : `Read usage with a cookie copied from a chatgpt.com tab signed in as ${displayLabel}`, onPress: view.Handler(() => { if (env.openCookiePage) env.openCookiePage(a.id); }) },
            [ui.text("Cookie", { ...MICRO, color: "text-chrome", noWrap: true })],
          )
        : null;
      const setActiveBtn = a.cooling
        ? ui.row({
            key: `account-cooling-${a.id}`, h: 20, px: 7, center: true, radius: 4, fill: "surface-1",
            help: `${displayLabel} is cooling. Set active becomes available ${a.cooldownUntil ? `in ${fmt.fmtCountdown((a.cooldownUntil - Date.now()) / 1000)} (${fmt.fmtClock(a.cooldownUntil)} local time)` : "after the cooldown"}.`,
          }, [ui.text("Set active", { ...MICRO, color: "text-faint", noWrap: true })])
        : a.needsLogin ? null : a.active
        ? ui.row({ key: `account-active-${a.id}`, h: 20, px: 7, center: true, radius: 4, fill: "surface-1", border: "border-base", borderWidth: 0.5, help: `${displayLabel} is the active account (${hoverLabel})` }, [
            ui.text("Active", { ...MICRO, color: "text-muted", noWrap: true }),
          ])
        : ui.row(
            { key: `account-set-active-${a.id}`, role: "button", label: `Set active account ${displayLabel}`, h: 20, px: 7, center: true, radius: 4, fill: "surface-2", hover: "surface-hover", press: "surface-press", hoverTransition: 0.14, help: `Use ${displayLabel} as the active account (${hoverLabel}) for new sessions`, onPress: view.Handler(() => { if (env.setActiveAccount) env.setActiveAccount(a.id); }) },
            [ui.text("Set active", { ...MICRO, color: "text-chrome", noWrap: true })],
          );
      const logoutBtn = ui.row(
        { key: `account-logout-${a.id}`, role: "button", label: "Logout", h: 20, px: 7, center: true, radius: 4, fill: "surface-2", hover: "surface-hover", press: "surface-press", hoverTransition: 0.14, help: `Log out ${displayLabel} (${hoverLabel})`, onPress: view.Handler(() => { if (env.logoutAccount) env.logoutAccount(a.id); }) },
        [ui.text("Logout", { ...MICRO, color: "text-muted", noWrap: true })],
      );
      const parts = [];
      if (index > 0) parts.push(ui.box({ key: `account-sep-${a.id}`, w: "full", h: ACCOUNT_SEPARATOR_H, shrink: false, fill: "border-weak" }));
      // Set active and Logout only appear while the Accounts list is being edited.
      const actionParts = compact([codexLoginBtn, cookieBtn, (edit || a.active) ? setActiveBtn : null, edit ? logoutBtn : null]);
      const actions = actionParts.length
        ? ui.row({ key: `account-actions-${a.id}`, h: ACCOUNT_ACTIONS_H, gap: 6, shrink: false, align: "center" }, actionParts)
        : null;
      const quota = a.confirmed === false
        ? ui.text("Usage not visible until ChatGPT sign-in", { ...TINY, color: "text-faint", wrap: true, shrink: true, minW: 0 })
        : ui.row({ key: `account-bars-${a.id}`, gap: 12, align: "center", shrink: false }, [
            accountInlineBar(`account-bar-5h-${a.id}`, "5h", w5, barW),
            accountInlineBar(`account-bar-wk-${a.id}`, "Wk", wk, barW),
          ]);
      const besideDetails = inlineActions && (a.confirmed !== false || innerW >= 500);
      // The list's height cap is computed in the pass below.
      const details = ui.col({ key: `account-details-${a.id}`, gap: ACCOUNT_ROW_GAP, minW: 0,
        ...(besideDetails ? { grow: 1, shrink: true } : { w: "full" }) }, [
        ui.row({ w: "full", gap: 6, align: "center", help: accountHelp(a) }, [
          ui.icon(bad ? "warning" : "lock", { size: 13, color: bad ? "icon-weak" : busy ? "status-success" : "icon-weak" }),
          ui.col({ gap: 1, shrink: true, minW: 0, grow: 1 }, compact([
            ui.row({ w: "full", gap: 4, align: "center" }, [
              ui.text(`[${displayLabel}]`, { ...MICRO, weight: a.active ? "semibold" : "regular", color: "text-chrome", noWrap: true, shrink: false }),
              ui.text(sub, { ...TINY, color: "text-muted", truncate: true, shrink: true, minW: 0 }),
              offer && ui.text(`· ${offer.text}`, { ...TINY, tabular: true, color: offer.soon ? "status-warning" : "text-faint", truncate: true, shrink: true, minW: 0 }),
            ]),
            localNote && ui.text(localNote, { ...TINY, color: "text-faint", truncate: true, shrink: true, minW: 0 }),
          ])),
        ]),
        ui.row({ key: `account-quota-${a.id}`, w: "full", pl: 19, minH: ACCOUNT_QUOTA_H, align: "center" }, [quota]),
      ]);
      const row = { key: `account-${a.id}`, w: "full", px: 12, py: ACCOUNT_ROW_PY, shrink: false };
      parts.push(besideDetails
        ? ui.row({ ...row, gap: 8, align: "center" }, compact([details, actions]))
        : ui.col({ ...row, gap: ACCOUNT_ROW_GAP }, compact([details, actions && ui.row({ w: "full", justify: "end" }, [actions])])));
      return ui.col({ key: `account-block-${a.id}`, w: "full" }, parts);
    };
    for (let index = 0; index < v.accounts.length; index++) {
      const a = v.accounts[index];
      rowHeights.push(accountRowHeight(a, inlineActions && (a.confirmed !== false || innerW >= 500)));
    }
  }
  // The host's own list scrolls with the wheel; a plain nested column only
  // clipped. A host without ui.virtualList shows every row and lets the page scroll.
  const maxHeight = accountListMaxHeight(rowHeights);
  const accounts = v.accounts.length;
  const list = accounts && typeof ui.virtualList === "function"
    ? ui.virtualList({
      key: "accounts-scroll", w: "full", maxH: maxHeight, minH: 0, shrink: true,
      count: accounts, estimatedRowHeight: 72, gap: 0,
      version: JSON.stringify(v.accounts),
      rowKey: (i) => v.accounts[i].id,
      renderRow: renderAccount,
    })
    : ui.col({ key: "accounts-scroll", w: "full", ...(accounts ? {} : { maxH: maxHeight }) }, accounts ? v.accounts.map((_a, index) => renderAccount(index)) : rows);
  return ui.col({ key: "accounts-list", w: "full", radius: 6, fill: "bg-base", border: "border-base", borderWidth: 0.5, pad: 0.5 }, [list]);
}

function buildErrors(env, view, pal, v, innerW) {
  if (!v.errors.length) return null;
  const rows = v.errors.map((e, i) => {
    const statusText = e.status != null ? `HTTP ${e.status}` : e.kind;
    const head = `${fmt.fmtClock(e.at)} · ${statusText}${e.model ? ` · ${e.model}` : ""}`;
    return ui.row({ key: `err-${i}`, w: "full", px: 12, py: 5, gap: 8, align: "center", help: e.detail || head }, [
      ui.icon("warning", { size: 13, color: "icon-weak" }),
      ui.col({ gap: 1, shrink: true, minW: 0, grow: 1 }, [
        ui.text(head, { ...MICRO, color: "text-muted", noWrap: true }),
        ui.text(e.detail || "—", { ...TINY, color: "text-faint", truncate: true, shrink: true, minW: 0 }),
      ]),
    ]);
  });
  return ui.col({ w: "full", radius: 6, fill: "bg-base", border: "border-base", borderWidth: 0.5, pad: 0.5 }, rows);
}

module.exports = { buildModels, buildQuotaBlocks, buildAccounts, buildErrors };
