// Composes the Codex tab: header and share rail, then the tile map, the time
// strip, the model rows, the identities (accounts) section and the recent errors,
// laid out like OpenCode's Context page. Everything here is synchronous: data
// arrives through env.state.
const ui = require("@opencode/ui");
const palette = require("./palette");
const { buildView } = require("./shape");
const fmt = require("./format");
const charts = require("./charts");
const ledger = require("./ledger");
const { LINE, SUB, MICRO, compact, gap, inlineDot, modeBtn, sectionHeader, statusCard } = require("./shared");

const WINDOWS = ["24u", "24h", "7d", "30d", "all"];

function header(env, view, v) {
  const state = env.state;
  const hero = v.hero;
  const total = v.totals.input + v.totals.output;
  const requests = Math.round(v.totals.requests);
  const hasPct = hero.pct != null;
  const heroHelp = hasPct
    ? `Average ${hero.label} usage: ${fmt.fmtPct2(hero.pct)}${hero.resetSec > 0 ? ` (next reset in ${fmt.fmtCountdown(hero.resetSec)})` : ""}.`
    : "Tokens sent and received in this window. The proxy reports no plan quota yet.";
  // With a quota percentage the ring leads, like Prism's plan-quota header;
  // without one the token count leads and the request count takes its slot.
  const tokens = `${fmt.fmtTokens(total)}\u2009𝐓`;
  const headline = hasPct ? fmt.fmtPct(Math.min(100, hero.pct)) : tokens;
  const second = hasPct ? tokens : `${requests} request${requests === 1 ? "" : "s"}`;
  const left = ui.row({ align: "center", gap: 0, shrink: false, help: heroHelp }, compact([
    hasPct && ui.progressCircle({ appearance: "indicator", size: 16, strokeWidth: 2, percentage: Math.max(0, Math.min(100, hero.pct)), overlay: "surface-press" }),
    hasPct && gap(7),
    ui.text(headline, { size: 16, weight: "medium", lineHeight: 20, tracking: -0.04, tabular: true, color: "text-chrome", noWrap: true }),
    gap(7),
    inlineDot(),
    gap(7),
    ui.text(second, { ...LINE, tabular: true, color: "text-muted", noWrap: true }),
    gap(7),
    inlineDot(),
    gap(7),
    ui.text(`${fmt.fmtPct2(v.totals.cachedPct)}\u2009ℂ`, { ...MICRO, tabular: true, color: "text-faint", noWrap: true }),
    gap(7),
    inlineDot(),
    gap(7),
    ui.text(fmt.fmtCost(v.totals.cost), { ...MICRO, tabular: true, color: "text-faint", noWrap: true }),
  ]));

  const right = ui.row({ gap: 2, align: "center", shrink: false }, WINDOWS.map((win) => modeBtn(view, `pw-${win}`, fmt.windowLabel(win), state.win === win, () => {
    state.win = win;
    env.refresh();
    env.reload();
  })));

  // Wrap the filters as a group only when the actual labels no longer fit.
  return ui.row({ key: "codex-head", w: "full", wrap: true, align: "center", justify: "between", gap: 4 }, [left, right]);
}

// A thin proportional bar: each model's share of the window's tokens.
function rail(env, pal, v) {
  const state = env.state;
  if (v.rail.length === 0) return ui.box({ key: "codex-rail", w: "full", h: 4, radius: 1.5, fill: "surface-2", shrink: false });
  const focus = state.selected || state.focus;
  const segs = v.rail.map((seg, i) => {
    const cat = pal.family(seg.family);
    const lit = !focus || focus === seg.id;
    return ui.box({
      key: `rs-${i}`,
      grow: seg.value,
      h: 4,
      radius: 1,
      fill: lit && focus ? "surface-inverse" : cat.dotHex,
      opacity: focus == null ? 0.92 : lit ? 1 : 0.3,
    });
  });
  return ui.frame({ key: "codex-rail", w: "full", h: 8, shrink: false, help: "Each model's share of the window's tokens" }, [
    ui.box({ pin: { left: 0, right: 0, top: 2 }, h: 4, radius: 1.5, fill: "surface-2" }),
    ui.row({ pin: { left: 0, right: 0, top: 2 }, h: 4, gap: 1, align: "center" }, segs),
  ]);
}

const TAB_TOP = 6;
const SECTION_GAP = 9;

function body(env, view, pal, v, innerW, padX, viewportH) {
  const state = env.state;
  // Fill short pages, but keep the natural content height for scrolling.
  const page = (parts) => ui.col({
    key: "codex-body", w: "full", minH: viewportH, grow: 1, shrink: false,
    px: padX, pt: 10, pb: 10, gap: SECTION_GAP, justify: "between",
  }, parts);

  if (state.status === "error" || state.status === "loading") {
    const failed = state.status === "error";
    return page([statusCard(view, failed ? "codex-error" : "codex-loading",
      failed ? "Codex's proxy didn't answer" : "Loading usage",
      failed ? state.error : "Reading the proxy's usage log.",
      failed ? { label: "Retry", onPress: () => env.reload() } : null)]);
  }

  const total = v.totals.input + v.totals.output;
  const overview = [header(env, view, v), rail(env, pal, v)];
  if (state.error) overview.push(ui.text(state.error, { ...MICRO, color: "text-muted", wrap: true }));
  const quotaBlocks = ledger.buildQuotaBlocks(env, view, pal, v, innerW);
  if (quotaBlocks) overview.push(quotaBlocks);
  const parts = [ui.col({ key: "sec-overview", w: "full", gap: SECTION_GAP }, overview)];
  if (v.rows.length === 0) {
    parts.push(statusCard(view, "codex-empty", "No requests in this window", "Usage appears here as soon as a request goes through the proxy.", null));
  } else {
    if (v.tileItems.length) parts.push(charts.buildTiles(env, view, pal, v, innerW));
    parts.push(charts.buildStrip(env, view, pal, v, innerW));
    parts.push(ui.col({ key: "sec-models", w: "full", gap: 4 }, [
      sectionHeader("hdr-models", "Models", ui.text(`${fmt.fmtTokens(total)} · ${fmt.fmtCost(v.totals.cost)}`, { ...MICRO, tabular: true, color: "text-faint" })),
      ledger.buildModels(env, view, pal, v, innerW),
    ]));
  }
  // Recent errors sits above Accounts so the identities section stays at the
  // very bottom of the tab (the coralbricks-proxy Keys-section placement).
  const errors = ledger.buildErrors(env, view, pal, v, innerW);
  if (errors) parts.push(ui.col({ key: "sec-errors", w: "full", gap: 4 }, [sectionHeader("hdr-errors", "Recent errors"), errors]));
  const live = state.statusReport || {};
  const fast = live.fastMode === true;
  const promo = !!live.fastPromoUntil;
  const eligible = !promo || (live.accounts || []).some(a => /^(team|business)$/i.test(a.plan));
  const available = fast || (eligible && Array.isArray(live.fastModels) && live.fastModels.length > 0);
  const confirm = available && !fast && !promo && state.confirmFastMode;
  const rates = "Fast uses 2× the included quota on GPT-6.3 and 6.2, and 2.5× on GPT-6.1 and 6.0. Credits cost 2× the Standard rate.";
  const label = state.savingFastMode ? "Fast: …" : fast ? "Fast: On" : "Fast: Off";
  const fastBtn = ui.row({
    key: "fast-mode", label, h: 22, px: 8, center: true, radius: 4, fill: "surface-2",
    help: !eligible ? "The Standard-rate Fast promotion requires ChatGPT Business."
      : !available ? "No models currently advertise Fast mode."
      : promo ? "Business only: Fast uses Standard quota through Dec 31, 2026. Turns off at midnight local time."
      : rates,
    ...(available && !state.savingFastMode ? {
      role: "button", hover: "surface-hover", press: "surface-press", hoverTransition: 0.18,
      onPress: view.Handler(() => env.setFastMode(!fast, promo)),
    } : {}),
  }, [ui.text(label, { ...MICRO, color: !available ? "text-faint" : fast ? "status-success" : "text-chrome", noWrap: true })]);
  const fastWarning = confirm && ui.col({ key: "fast-warning", w: "full", gap: 6, p: 8, radius: 4, fill: "surface-1" }, [
    ui.text(`${rates} Enable Fast across all sessions?`, { ...MICRO, color: "status-warning", w: "full", wrap: true }),
    ui.row({ gap: 8, align: "center" }, [
      ui.row({ key: "fast-cancel", role: "button", label: "Cancel", h: 22, px: 8, center: true, radius: 4, fill: "surface-2", hover: "surface-hover", onPress: view.Handler(() => env.cancelFastMode()) },
        [ui.text("Cancel", { ...MICRO, color: "text-chrome", noWrap: true })]),
      ui.row({ key: "fast-confirm", role: "button", label: "Enable Fast", h: 22, px: 8, center: true, radius: 4, fill: "surface-2", hover: "surface-hover", onPress: view.Handler(() => env.setFastMode(true, false, true)) },
        [ui.text("Enable Fast", { ...MICRO, color: "status-warning", noWrap: true })]),
    ]),
  ]);
  const addAccountBtn = ui.row(
    { key: "accounts-add", role: "button", label: "Add account", h: 22, px: 8, center: true, radius: 4, fill: "surface-2", hover: "surface-hover", press: "surface-press", hoverTransition: 0.18, help: "Sign in with ChatGPT through OpenCode's Add OAuth flow to add another account", onPress: view.Handler(() => { if (env.addAccount) env.addAccount(); }) },
    [ui.text("Add account", { ...MICRO, color: "text-chrome", noWrap: true })],
  );
  const title = `Accounts (${v.accounts.length})${v.activeAccount ? ", active:" : ""}`;
  // Set active, Logout and Add account only show while the list is being edited.
  const edit = state.accountsEdit === true;
  const editBtn = ui.row(
    { key: "accounts-edit", role: "button", label: edit ? "Done editing accounts" : "Edit accounts", h: 22, px: 8, center: true, radius: 4, fill: edit ? "surface-1" : "surface-2", hover: "surface-hover", press: "surface-press", hoverTransition: 0.18, help: edit ? "Hide the account controls" : "Show Set active, Logout and Add account", onPress: view.Handler(() => { state.accountsEdit = !edit; env.refresh(); }) },
    [ui.text(edit ? "Done" : "Edit", { ...MICRO, color: "text-chrome", noWrap: true })],
  );
  const actions = ui.row({ gap: 8, align: "center" }, compact([
    fastBtn,
    edit && addAccountBtn,
    editBtn,
  ]));
  parts.push(ui.col({ key: "sec-accounts", w: "full", gap: 4 }, [
    ui.row({ key: "hdr-accounts", w: "full", h: 20, align: "center", justify: "between" }, compact([
      ui.row({ gap: 4, align: "center" }, compact([
        ui.text(title, { ...SUB, color: "text-muted", noWrap: true }),
        v.activeAccount && ui.text(v.activeAccount.replace(/^acc/, "#"), { ...SUB, weight: "bold", color: "text-chrome", noWrap: true }),
      ])),
      innerW >= 305 && actions,
    ])),
    ...(innerW < 305 ? [actions] : []),
    ...(fastWarning ? [fastWarning] : []),
    ledger.buildAccounts(env, view, pal, v, innerW, edit),
  ]));
  return page(parts);
}

function render(env, view, props) {
  const state = env.state;
  if (env.onRender) env.onRender(props || {});

  const width = (props && props.width) || 440;
  const viewportH = Math.max(0, Math.floor((props && props.height) || 0) - TAB_TOP);
  const padX = width < 380 ? 14 : 20;
  const innerW = Math.max(210, Math.floor(width - padX * 2));
  const pal = palette.resolve(env.Theme);
  const cols = innerW >= 520 ? 48 : innerW >= 380 ? 36 : 26;
  const ready = state.status === "ready" && state.usage;
  const win = WINDOWS.includes(state.win) ? state.win : "24h";
  const seriesWindow = win === "all" ? "30d" : win;
  const v = ready ? buildView({
    usage: state.usage,
    status: state.statusReport,
    series: state.seriesWindow === seriesWindow ? state.series : null,
    win,
    timeMode: state.timeMode,
    cols,
    now: state.updated,
  }) : null;

  const version = [state.status, state.rev, pal.key, innerW, viewportH, win, state.timeMode, state.selected || "", state.focus || "", state.showAll ? 1 : 0, state.accountsEdit ? 1 : 0].join(":");
  const content = view.Memo("codex-content", version, () => body(env, view, pal, v, innerW, padX, viewportH));
  return ui.col({ key: "codex-tab", w: "full", h: "full", pt: TAB_TOP }, [
    ui.col({ key: "codex-scroll", w: "full", grow: 1, minH: 0, scrollY: true }, [content]),
  ]);
}

module.exports = { render };
