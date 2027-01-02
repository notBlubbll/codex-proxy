// codex-proxy/index.js — OpenCode V2 plugin: a local OpenAI-only proxy that turns
// Codex / ChatGPT OAuth logins into the ChatGPT Codex model provider for OpenCode.
//
// Modelled on two projects:
//   - CLIProxyAPI (github.com/router-for-me/CLIProxyAPI): its OpenAI side is the
//     Codex OAuth account pool — auth.json / CLIProxyAPI auth files, token refresh at
//     https://auth.openai.com/oauth/token (client_id app_EMoamEEZ73f0CkXaXp7hrann),
//     requests to https://chatgpt.com/backend-api/codex/responses with the Codex
//     dialect headers (Originator: codex-tui, ChatGPT-Account-ID, Session-Id,
//     X-Codex-Routing-Hint) and Responses body normalisation (store:false,
//     stream:true, include reasoning.encrypted_content, role system→developer, ...).
//   - coralbricks-proxy (github.com/notBlubbll/coralbricks-proxy): the OpenCode V2
//     plugin shape — a server started from setup(ctx) in every plugin load, a local
//     loopback HTTP proxy, per-session account pinning, pre-commit buffered SSE
//     validation/retries, patient retry classes, usage accounting and the panel RPC.
//
// Only OpenAI is implemented. No Claude / Gemini / Grok / Kimi / Meta / Devin.
//
// Routes (default http://127.0.0.1:17340):
//   POST /v1/responses            OpenAI Responses API (native pass-through to Codex,
//                                 stream or non-stream)
//   POST /v1/chat/completions     OpenAI Chat Completions translated to Responses
//   GET  /v1/models               Codex model catalog (OpenAI list shape)
//   GET  /status                  proxy / account / quota / session status
//   GET  /accounts                registered Codex accounts (never tokens)
//   POST /accounts                {"pin":{...}} {"unpin":"ses_.."} {"refresh":true} {"reload":true}
//   GET  /usage                   token usage windows (24h / 7d / 30d / all)
//
// Credentials: the proxy owns them. Codex OAuth accounts are read from
// ~/.codex/auth.json (Codex CLI / Desktop), extra files in CODEX_PROXY_AUTH_FILES,
// ~/.codex-proxy/accounts/*.json and CLIProxyAPI's ~/.cli-proxy-api/codex-*.json.
// Refreshed tokens are written back to the source file (Codex keeps working).
//
// Environment overrides:
//   CODEX_PROXY_PORT (17340), CODEX_PROXY_UPSTREAM (https://chatgpt.com/backend-api/codex),
//   CODEX_PROXY_TOKEN_URL, CODEX_PROXY_AUTH_FILES, CODEX_PROXY_AUTH_DIR,
//   CODEX_PROXY_STATE, CODEX_PROXY_USAGE_JSONL, CODEX_PROXY_USAGE_JSON, CODEX_PROXY_LOG,
//   CODEX_PROXY_CLIENT_VERSION (0.180.0), CODEX_PROXY_RETRY_BUDGET_MS (600000),
//   CODEX_PROXY_MAX_ATTEMPTS (12), CODEX_PROXY_KEEPALIVE_MS (15000),
//   CODEX_PROXY_UPSTREAM_IDLE_MS (900000), CODEX_PROXY_NO_REGISTER=1.

import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const VERSION = "1.1.0";
const LISTEN_HOST = "127.0.0.1";
const PORT_DEFAULT = 17340;
const UPSTREAM_DEFAULT = "https://chatgpt.com/backend-api/codex";
const TOKEN_URL_DEFAULT = "https://auth.openai.com/oauth/token";
const OPENCODE_UPSTREAM_DEFAULT = "https://api.openai.com/v1";
const OPENCODE_TOKEN_URL_DEFAULT = "https://auth.openai.com/api/accounts/oauth/token";
const OPENCODE_REVOKE_URL_DEFAULT = "https://auth.openai.com/api/accounts/oauth/revoke";
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const ORIGINATOR = "codex-tui";
const USER_AGENT_DEFAULT = "codex-tui/0.154.0 (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; 0.154.0)";
const CLIENT_VERSION_DEFAULT = "0.180.0";
const PROVIDER_ID = "codex";
const RESPONSES_PACKAGE = "@opencode/ai/providers/openai-compatible/responses";
const HOME = os.homedir();
const CODEX_HOME = process.env.CODEX_HOME || path.join(HOME, ".codex");
const UPSTREAM_BASE = (process.env.CODEX_PROXY_UPSTREAM || UPSTREAM_DEFAULT).replace(/\/+$/, "");
const OPENCODE_UPSTREAM = (process.env.CODEX_PROXY_OPENCODE_UPSTREAM || OPENCODE_UPSTREAM_DEFAULT).replace(/\/+$/, "");
const TOKEN_URL = process.env.CODEX_PROXY_TOKEN_URL || TOKEN_URL_DEFAULT;
const OPENCODE_TOKEN_URL = process.env.CODEX_PROXY_OPENCODE_TOKEN_URL || OPENCODE_TOKEN_URL_DEFAULT;
const OPENCODE_REVOKE_URL = process.env.CODEX_PROXY_OPENCODE_REVOKE_URL || OPENCODE_REVOKE_URL_DEFAULT;
const CLIENT_VERSION = process.env.CODEX_PROXY_CLIENT_VERSION || CLIENT_VERSION_DEFAULT;
const STATE_FILE = process.env.CODEX_PROXY_STATE || path.join(PLUGIN_DIR, ".codex-proxy.json");
const IDENTITIES_DIR = process.env.CODEX_PROXY_ACCOUNTS_DIR || path.join(path.dirname(STATE_FILE), "accounts");
const PRIMARY_AUTH_FILE = path.resolve(CODEX_HOME, "auth.json");
const USAGE_JSONL = process.env.CODEX_PROXY_USAGE_JSONL || path.join(PLUGIN_DIR, ".codex-usage.jsonl");
const USAGE_JSON = process.env.CODEX_PROXY_USAGE_JSON || path.join(PLUGIN_DIR, ".codex-usage.json");
const LOG_FILE = process.env.CODEX_PROXY_LOG || path.join(PLUGIN_DIR, ".codex-proxy.log");
const MODELS_CACHE_FILE = process.env.CODEX_PROXY_STATE
  ? path.join(path.dirname(process.env.CODEX_PROXY_STATE), ".codex-models.json")
  : path.join(PLUGIN_DIR, ".codex-models.json");
const MAX_ATTEMPTS = Math.max(1, Number(process.env.CODEX_PROXY_MAX_ATTEMPTS) || 12);
const RETRY_BUDGET_MS = Math.max(1000, Number(process.env.CODEX_PROXY_RETRY_BUDGET_MS) || 10 * 60 * 1000);
const KEEPALIVE_MS = Math.max(50, Number(process.env.CODEX_PROXY_KEEPALIVE_MS) || 15_000);
const UPSTREAM_IDLE_MS = Math.max(5000, Number(process.env.CODEX_PROXY_UPSTREAM_IDLE_MS) || 15 * 60 * 1000);
const HEADER_TIMEOUT_MS = Math.max(1000, Number(process.env.CODEX_PROXY_HEADER_TIMEOUT_MS) || 60_000);
const REFRESH_MARGIN_MS = 120_000;
const SESSION_LIVE_MS = 30 * 60 * 1000;
const SESSION_PIN_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const USAGE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const USAGE_MAX_BYTES = 5 * 1024 * 1024;
const MAX_RECENT_ERRORS = 25;

// ---------------------------------------------------------------------------
// Logging / tiny utilities
// ---------------------------------------------------------------------------

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try { fs.appendFileSync(LOG_FILE, line); } catch {}
  // OpenCode's server may run plugin stderr on a closed pipe (async EPIPE), so only
  // echo to stderr on explicit request (useful when running standalone in a terminal).
  if (process.env.CODEX_PROXY_STDERR === "1") {
    try { process.stderr.write(line); } catch {}
  }
}

function sha1hex(s) {
  return crypto.createHash("sha1").update(String(s)).digest("hex");
}

function stableUuid(seed) {
  const b = crypto.createHash("sha1").update(String(seed)).digest();
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.subarray(0, 16).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function maskSecret(s) {
  const t = String(s || "");
  if (!t) return "";
  if (t.length <= 12) return `${t.slice(0, 2)}…${t.slice(-2)}`;
  return `${t.slice(0, 4)}…${t.slice(-4)}`;
}

function maskEmail(e) {
  const t = String(e || "");
  const at = t.indexOf("@");
  if (at <= 1) return t;
  return `${t.slice(0, 2)}…${t.slice(at)}`;
}

function safeParseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function sleep(ms, isCancelled) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, Math.max(0, ms));
    if (isCancelled) {
      const tick = setInterval(() => {
        if (isCancelled()) { clearTimeout(t); clearInterval(tick); resolve(); }
      }, 100);
      tick.unref?.();
    }
  });
}

function stampOf(file) {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch { return ""; }
}

function ensureDirFor(file) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch {}
}

function atomicWriteFile(file, data) {
  ensureDirFor(file);
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.copyFileSync(tmp, file);
    } finally {
      try { fs.unlinkSync(tmp); } catch {}
    }
    if (e && e.code !== "EPERM" && e.code !== "EACCES") throw e;
  }
}

function openaiError(message, type = "api_error", code = null, param = null) {
  return { error: { message: String(message || "error"), type: type || "api_error", param: param ?? null, code: code ?? null } };
}

function jsonError(message, type, code) {
  return openaiError(message, type, code);
}

// ---------------------------------------------------------------------------
// Runtime shared slots (survive plugin hot reloads)
// ---------------------------------------------------------------------------

const runtime = (globalThis.__codexProxyRuntime ||= {
  active: 0,
  reqSeq: 0,
  retries: 0,
  attempts: 0,
  model: null,
  updated: 0,
  streams: new Map(),
  recentErrors: [],
  lastCatalog: null,
});

const accounts = (globalThis.__codexProxyAccounts ||= new Map()); // id -> Account
const activeAccount = (globalThis.__codexProxyActiveAccount ||= { id: null }); // preferred identity for new/live sessions
// OpenAI lists the Business promotion through Dec 31, without a time zone.
// Save the local midnight deadline so a restart or time zone change can't extend it.
const FAST_PROMO_END = new Date(2027, 0, 1).getTime();
const fastMode = (globalThis.__codexProxyFastMode ||= { enabled: false, until: null });
const quotaByEmail = (globalThis.__codexProxyQuotaByEmail ||= {}); // persisted last-known quota per account email
// Cookies pasted from a signed-in chatgpt.com tab, by account id, for accounts
// whose sign-in chatgpt.com rejects. Kept in the state file next to the quota.
const browserCookies = (globalThis.__codexProxyBrowserCookies ||= {});
// When each account's plan or offer ends, by email, as the account check reported it.
const entitlements = (globalThis.__codexProxyEntitlements ||= {});
const pins = (globalThis.__codexProxyPins ||= new Map()); // sessionID -> { account, ts }
const sessions = (globalThis.__codexProxySessions ||= new Map()); // sessionID -> { last, requests, model, account }
const refreshing = (globalThis.__codexProxyRefreshing ||= new Map()); // account id -> Promise
const usage = (globalThis.__codexProxyUsage ||= {
  loaded: false,
  records: [],
  lifetime: {},
  refreshed: 0,
  writeTimer: null,
});
let stateDirty = false;
let stateWriteTimer = null;
let lastAccountScan = 0;

function pushRecentError(rec) {
  const r = { at: Date.now(), ...rec };
  runtime.recentErrors.unshift(r);
  if (runtime.recentErrors.length > MAX_RECENT_ERRORS) runtime.recentErrors.length = MAX_RECENT_ERRORS;
  return r;
}

// ---------------------------------------------------------------------------
// State file (pins + session activity)
// ---------------------------------------------------------------------------

function readStateFile() {
  try { return safeParseJson(fs.readFileSync(STATE_FILE, "utf8")); } catch { return null; }
}

function loadSavedQuotas(quotas) {
  if (!isPlainObject(quotas)) return;
  for (const [email, q] of Object.entries(quotas)) {
    if (!isPlainObject(q)) continue;
    const key = email.toLowerCase();
    // Another location may have observed a limit since the last disk write.
    if (!quotaByEmail[key] || q.updatedAt > quotaByEmail[key].updatedAt) quotaByEmail[key] = q;
  }
}

function loadState() {
  const j = readStateFile();
  if (!j) return;
  const now = Date.now();
  if (typeof j.activeAccount === "string" && j.activeAccount) activeAccount.id = j.activeAccount;
  fastMode.enabled = j.fastMode === true;
  fastMode.until = fastMode.enabled && (j.fastModeUntil !== null || Date.now() < FAST_PROMO_END)
    ? Math.min(Number(j.fastModeUntil) || FAST_PROMO_END, FAST_PROMO_END) : null;
  expireFastMode();
  loadSavedQuotas(j.quotas);
  for (const [email, e] of Object.entries(isPlainObject(j.entitlements) ? j.entitlements : {})) {
    if (isPlainObject(e) && Number(e.endsAt) > 0) entitlements[email] = e;
  }
  for (const [id, c] of Object.entries(isPlainObject(j.cookies) ? j.cookies : {})) {
    if (isPlainObject(c) && (typeof c.cookie === "string" || typeof c.token === "string" || typeof c.sessionToken === "string")) {
    browserCookies[id] = {
      savedAt: Number(c.savedAt) || 0,
      ...(typeof c.cookie === "string" && c.cookie.trim() ? { cookie: c.cookie.trim() } : {}),
      ...(typeof c.token === "string" && c.token.trim() ? { token: c.token.trim() } : {}),
      ...(typeof c.sessionToken === "string" && c.sessionToken.trim() ? { sessionToken: c.sessionToken.trim(), sessionExpires: Number(c.sessionExpires) || 0 } : {}),
    };
  }
  }
  if (isPlainObject(j.pins)) {
    for (const [sid, p] of Object.entries(j.pins)) {
      if (typeof sid !== "string") continue;
      if (typeof p === "string") pins.set(sid, { account: p, ts: now });
      else if (isPlainObject(p) && typeof p.account === "string") pins.set(sid, { account: p.account, ts: Number(p.ts) || now });
    }
  }
  if (isPlainObject(j.sessions)) {
    for (const [sid, s] of Object.entries(j.sessions)) {
      if (!isPlainObject(s)) continue;
      sessions.set(sid, {
        last: Number(s.last) || 0,
        requests: Number(s.requests) || 0,
        model: typeof s.model === "string" ? s.model : null,
        account: typeof s.account === "string" ? s.account : null,
      });
    }
  }
  prunePins(now);
}

function prunePins(now = Date.now()) {
  for (const [sid, p] of [...pins]) {
    const s = sessions.get(sid);
    const last = Math.max(p.ts || 0, s?.last || 0);
    if (now - last > SESSION_PIN_TTL_MS) pins.delete(sid);
  }
}

function scheduleStateSave() {
  stateDirty = true;
  if (stateWriteTimer) return;
  stateWriteTimer = setTimeout(() => {
    stateWriteTimer = null;
    saveStateNow();
  }, 1500);
  stateWriteTimer.unref?.();
}

function saveStateNow() {
  if (!stateDirty) return;
  stateDirty = false;
  const now = Date.now();
  prunePins(now);
  const out = { version: 1, updated: now, activeAccount: activeAccount.id || null,
    fastMode: fastMode.enabled, fastModeUntil: fastMode.until, quotas: quotaByEmail, pins: {}, sessions: {} };
  for (const [sid, p] of pins) out.pins[sid] = { account: p.account, ts: p.ts };
  for (const [sid, s] of sessions) {
    if (now - s.last > USAGE_RETENTION_MS) continue;
    out.sessions[sid] = s;
  }
  if (Object.keys(browserCookies).length) out.cookies = browserCookies;
  if (Object.keys(entitlements).length) out.entitlements = entitlements;
  try {
    atomicWriteFile(STATE_FILE, JSON.stringify(out, null, 2) + "\n");
    return true;
  } catch (e) {
    stateDirty = true;
    log(`state save failed: ${e?.message || e}`);
    return false;
  }
}

function setPin(sessionID, accountID) {
  const prev = pins.get(sessionID);
  if (prev && prev.account === accountID) { prev.ts = Date.now(); scheduleStateSave(); return; }
  pins.set(sessionID, { account: accountID, ts: Date.now() });
  const s = sessions.get(sessionID);
  if (s) s.account = accountID;
  scheduleStateSave();
}

function touchSession(sessionID, accountID, model) {
  const s = sessions.get(sessionID) || { last: 0, requests: 0, model: null, account: null };
  s.last = Date.now();
  s.requests++;
  s.model = model;
  s.account = accountID;
  sessions.set(sessionID, s);
  const p = pins.get(sessionID);
  if (p && p.account === accountID) p.ts = s.last;
  scheduleStateSave();
}

function liveSessionCount(accountID, now = Date.now()) {
  let n = 0;
  for (const [sid, s] of sessions) {
    if (s.account !== accountID) continue;
    if (now - s.last <= SESSION_LIVE_MS) n++;
  }
  return n;
}

// ---------------------------------------------------------------------------
// Accounts: reading Codex OAuth credentials from ~/.codex/auth.json,
// extra auth files and CLIProxyAPI's ~/.cli-proxy-api/codex-*.json
// ---------------------------------------------------------------------------

function decodeJwtClaims(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 ? "=".repeat(4 - (b64.length % 4)) : "";
    return JSON.parse(Buffer.from(b64 + pad, "base64").toString("utf8"));
  } catch { return null; }
}

function parseAccountFile(file) {
  let raw;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return null;
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch { return null; }
  if (!isPlainObject(raw)) return null;
  if (typeof raw.type === "string" && raw.type !== "codex" && !raw.tokens) return null;

  let format = null;
  let tokens = null;
  if (isPlainObject(raw.tokens)) {
    format = "codex";
    tokens = raw.tokens;
  } else if (typeof raw.access_token === "string" || typeof raw.refresh_token === "string") {
    format = "cli-proxy";
    tokens = {
      access_token: raw.access_token,
      refresh_token: raw.refresh_token,
      id_token: raw.id_token,
      account_id: raw.account_id,
    };
  }
  if (!format || !tokens) return null;
  const accessToken = typeof tokens.access_token === "string" ? tokens.access_token : "";
  const refreshToken = typeof tokens.refresh_token === "string" ? tokens.refresh_token : "";
  const idToken = typeof tokens.id_token === "string" ? tokens.id_token : "";
  if (!accessToken && !refreshToken) return null;
  // Codex API-key mode (auth_mode: "apikey") is not a ChatGPT subscription login.
  if (raw.auth_mode && raw.auth_mode !== "chatgpt") return null;

  const idClaims = decodeJwtClaims(idToken);
  const atClaims = decodeJwtClaims(accessToken);
  const authInfo = (idClaims && idClaims["https://api.openai.com/auth"]) || (atClaims && atClaims["https://api.openai.com/auth"]) || {};
  const accountId = String(tokens.account_id || raw.account_id || authInfo.chatgpt_account_id || "").trim();
  const email = String(raw.email || (idClaims && idClaims.email) || (atClaims && atClaims.email) || "").trim();
  const planType = String(raw.plan_type || authInfo.chatgpt_plan_type || "free").trim();
  let expiresAt = 0;
  if (atClaims && Number.isFinite(atClaims.exp)) expiresAt = atClaims.exp * 1000;
  if (!expiresAt) {
    const expStr = raw.expired || raw.expires_at;
    if (expStr) expiresAt = Date.parse(expStr) || 0;
  }
  if (!expiresAt) expiresAt = Date.now() + 60 * 60 * 1000;

  const idSeed = accountId || `file:${path.resolve(file)}`;
  return {
    id: `acc-${sha1hex(idSeed).slice(0, 10)}`,
    file,
    format,
    fileStamp: stampOf(file),
    label: email || (accountId ? accountId.slice(0, 8) : path.basename(file)),
    email,
    accountId,
    planType,
    accessToken,
    refreshToken,
    idToken,
    expiresAt,
    lastRefresh: typeof raw.last_refresh === "string" ? raw.last_refresh : null,
    // Which OAuth client issued the login (see OAUTH_CLIENTS); empty = the Codex CLI client.
    clientID: typeof raw.client_id === "string" ? raw.client_id.trim() : "",
    tokenURL: typeof raw.token_url === "string" ? raw.token_url.trim() : "",
    needsLogin: false,
    needsLoginReason: null,
    cooldownUntil: 0,
    cooldownReason: null,
    quota: null,
    lastUsedAt: 0,
  };
}

function collectAccountFiles() {
  const out = [];
  const add = (file, filter) => {
    try {
      if (filter && !filter(path.basename(file))) return;
      const st = fs.statSync(file);
      if (st.isFile()) out.push(path.resolve(file));
    } catch {}
  };
  add(path.join(CODEX_HOME, "auth.json"));
  const extraDirs = [];
  if (process.env.CODEX_PROXY_AUTH_DIR) extraDirs.push(...process.env.CODEX_PROXY_AUTH_DIR.split(/[;,]/).map((s) => s.trim()).filter(Boolean));
  extraDirs.push(IDENTITIES_DIR, path.join(CODEX_HOME, "auths"), path.join(HOME, ".codex-proxy", "accounts"));
  for (const dir of extraDirs) {
    try {
      for (const name of fs.readdirSync(dir).sort()) {
        if (name.toLowerCase().endsWith(".json")) add(path.join(dir, name));
      }
    } catch {}
  }
  // CLIProxyAPI's Codex auth files (read/write; same auth schema).
  try {
    const cpaDir = path.join(HOME, ".cli-proxy-api");
    for (const name of fs.readdirSync(cpaDir).sort()) {
      if (/^codex.*\.json$/i.test(name)) add(path.join(cpaDir, name));
    }
  } catch {}
  if (process.env.CODEX_PROXY_AUTH_FILES) {
    for (const f of process.env.CODEX_PROXY_AUTH_FILES.split(/[;,]/).map((s) => s.trim()).filter(Boolean)) add(f);
  }
  // dedupe paths
  return [...new Set(out)];
}

function isManagedIdentityFile(file) {
  try { return path.resolve(path.dirname(file)) === path.resolve(IDENTITIES_DIR); } catch { return false; }
}

function identityFileFor(acc) {
  const slug = String(acc.email || acc.label || acc.id).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "identity";
  return path.join(IDENTITIES_DIR, `codex-${slug}-${acc.id}.json`);
}

// Cache one Codex identity into the plugin-managed identities directory (CLIProxyAPI
// auth-file schema, so it is indistinguishable from a CLIProxyAPI Codex login).
function cacheIdentity(acc) {
  try {
    if (isManagedIdentityFile(acc.file)) return acc.file;
    fs.mkdirSync(IDENTITIES_DIR, { recursive: true });
    // Reuse an existing cached file for this identity id (whatever its label was).
    try {
      for (const name of fs.readdirSync(IDENTITIES_DIR)) {
        if (!name.toLowerCase().endsWith(".json")) continue;
        const f = path.join(IDENTITIES_DIR, name);
        const p = parseAccountFile(f);
        if (p && p.id === acc.id) return f;
      }
    } catch {}
    const target = identityFileFor(acc);
    const raw = {
      type: "codex",
      email: acc.email || undefined,
      id_token: acc.idToken || undefined,
      access_token: acc.accessToken,
      refresh_token: acc.refreshToken,
      account_id: acc.accountId || undefined,
      client_id: acc.clientID || undefined,
      token_url: acc.tokenURL || undefined,
      last_refresh: new Date().toISOString(),
      expired: new Date(acc.expiresAt).toISOString(),
      plan_type: acc.planType || undefined,
      label: acc.label || undefined,
      cached_at: new Date().toISOString(),
    };
    atomicWriteFile(target, JSON.stringify(raw, null, 2) + "\n");
    log(`cached identity ${acc.label} -> ${target}`);
    return target;
  } catch (e) {
    log(`cache identity failed: ${e?.message || e}`);
    return null;
  }
}

function importIdentityFile(file) {
  const abs = path.resolve(String(file || "").trim());
  const parsed = parseAccountFile(abs);
  if (!parsed) return { ok: false, file: abs, error: "not a Codex/ChatGPT auth file (needs chatgpt access/refresh tokens)" };
  const target = cacheIdentity(parsed);
  if (!target) return { ok: false, file: abs, error: "could not write cached identity" };
  return { ok: true, file: abs, id: parsed.id, label: parsed.label, target };
}

// Locate the Codex CLI binary so the dashboard's "Add account" button can start
// `codex login` for another ChatGPT account. Checks CODEX_PROXY_CODEX_BIN, PATH,
// the Windows ChatGPT/Codex desktop install and common Unix locations.
function findCodexBinary() {
  const candidates = [];
  const envBin = process.env.CODEX_PROXY_CODEX_BIN;
  if (envBin) candidates.push(envBin);
  const exts = process.platform === "win32"
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [""];
  for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) candidates.push(path.join(dir, `codex${ext}`));
  }
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    try {
      const base = path.join(process.env.LOCALAPPDATA, "OpenAI", "Codex", "bin");
      for (const d of fs.readdirSync(base).sort().reverse()) candidates.push(path.join(base, d, "codex.exe"));
    } catch {}
  }
  candidates.push(
    path.join(HOME, ".local", "bin", "codex"),
    path.join(HOME, ".codex", "bin", "codex"),
    "/usr/local/bin/codex",
    "/opt/homebrew/bin/codex",
  );
  for (const c of candidates) {
    try { if (fs.statSync(c).isFile()) return c; } catch {}
  }
  return null;
}

// "Add account": cache every currently loaded identity (so the current login is
// never lost), then start `codex login` detached. Completing the browser login
// updates ~/.codex/auth.json; the next scan adopts the new identity while the
// cached copy keeps the old one pooled.
function startCodexLogin() {
  ensureAccountsFresh();
  const cached = [];
  for (const acc of accounts.values()) {
    if (acc.format === "opencode" || isManagedIdentityFile(acc.file)) continue;
    const target = cacheIdentity(acc);
    if (target) cached.push({ id: acc.id, label: acc.label, file: path.basename(target) });
  }
  const bin = findCodexBinary();
  if (!bin) {
    return {
      ok: true, started: false, cached,
      message: "Codex CLI not found — sign in with the ChatGPT/Codex app; the previous account is cached automatically.",
    };
  }
  try {
    const child = spawn(bin, ["login"], { detached: true, stdio: "ignore", windowsHide: false });
    child.on("error", (e) => log(`codex login spawn error: ${e?.message || e}`));
    child.unref();
    log(`started Codex login: ${bin} login`);
    return {
      ok: true, started: true, bin, cached,
      message: "Codex login opened — sign in with the account you want to add. The previous account stays cached.",
    };
  } catch (e) {
    log(`codex login spawn failed: ${e?.message || e}`);
    return {
      ok: false, started: false, cached, error: String(e?.message || e),
      message: "Could not start Codex login — sign in with the ChatGPT/Codex app instead.",
    };
  }
}

// ---------------------------------------------------------------------------
// OpenCode integration piggyback: the built-in "Sign in with ChatGPT" OAuth
// (integration "openai", method "chatgpt-token-sharing") and its credential
// store. Add account starts the very same flow as OpenCode's own Add OAuth
// button (via the OpenCode server's /api/integration/openai/connect/oauth),
// token-sharing credentials are resolved live through
// ctx.integration.connection.resolve() (so OpenCode refreshes them itself), and
// logout deletes the credential through OpenCode's /api/credential endpoint.
// ---------------------------------------------------------------------------

function readOpenCodeService() {
  const candidates = [];
  if (process.env.CODEX_PROXY_OPENCODE_SERVICE_FILE) candidates.push(process.env.CODEX_PROXY_OPENCODE_SERVICE_FILE);
  const stateHome = process.env.XDG_STATE_HOME || path.join(HOME, ".local", "state");
  candidates.push(path.join(stateHome, "opencode", "service.json"));
  for (const file of candidates) {
    const j = safeParseJson((() => { try { return fs.readFileSync(file, "utf8"); } catch { return null; } })());
    if (isPlainObject(j) && typeof j.url === "string" && typeof j.password === "string" && j.url) {
      return { url: j.url.replace(/\/+$/, ""), password: j.password, file };
    }
  }
  return null;
}

function opencodeLocationQuery(directory) {
  try {
    const dir = directory !== undefined ? directory : globalThis.__codexProxyPluginCtx?.location?.directory;
    return dir ? `location[directory]=${encodeURIComponent(dir)}` : "";
  } catch { return ""; }
}

async function opencodeApiRequest(method, pathname, body, timeoutMs = 15000) {
  const svc = readOpenCodeService();
  if (!svc) throw new Error("OpenCode service not found (service.json)");
  const headers = { Authorization: "Basic " + Buffer.from(`opencode:${svc.password}`).toString("base64") };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(svc.url + pathname, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text().catch(() => "");
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) {
    const msg = (json && (json.message || json.error || json._tag)) || text.slice(0, 200) || `HTTP ${res.status}`;
    throw new Error(`OpenCode API ${method} ${pathname.split("?")[0]} failed (${res.status}): ${typeof msg === "string" ? msg : JSON.stringify(msg)}`);
  }
  return json;
}

function openExternalUrl(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return;
    if (process.platform === "win32") {
      spawn("rundll32", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch (e) { log(`could not open browser: ${e?.message || e}`); }
}

const ocSync = (globalThis.__codexProxyOcSync ||= { at: 0, promise: null });
if (!(ocSync.failed instanceof Map)) ocSync.failed = new Map(); // conn id -> { until, message }

// Mirror OpenCode's OpenAI OAuth connections (chatgpt-token-sharing and the
// legacy Codex browser/device methods) into the codex-proxy account pool.
async function syncOpenCodeIdentities({ force = false } = {}) {
  const ctx = globalThis.__codexProxyPluginCtx;
  if (!ctx?.integration?.list) return;
  const now = Date.now();
  if (!force && now - ocSync.at < 2500) return;
  if (ocSync.promise) return ocSync.promise;
  ocSync.at = now;
  ocSync.promise = (async () => {
    let list = [];
    try {
      const res = await ctx.integration.list();
      list = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
    } catch (e) {
      log(`opencode integration list failed: ${e?.message || e}`);
      return;
    }
    const openai = list.find((i) => i && i.id === "openai");
    const conns = Array.isArray(openai?.connections) ? openai.connections : [];
    const seen = new Set();
    for (const conn of conns) {
      if (!conn || conn.type !== "credential" || conn.method !== "oauth") continue;
      const cachedFail = ocSync.failed.get(conn.id);
      if (cachedFail && cachedFail.until > Date.now()) continue;
      let value = null;
      try {
        const r = await ctx.integration.connection.resolve(conn);
        value = r?.data ?? r;
        ocSync.failed.delete(conn.id);
      } catch (e) {
        const msg = String(e?.message || e);
        const revoked = /expired or was revoked|connect again|invalid_grant|refresh.?token/i.test(msg);
        let removed = false;
        if (revoked) {
          // Dead OpenCode credential (e.g. an old duplicate sign-in): remove it
          // from OpenCode's store once instead of retrying it every few seconds.
          try {
            const q = opencodeLocationQuery();
            await opencodeApiRequest("DELETE", `/api/credential/${encodeURIComponent(conn.id)}${q ? `?${q}` : ""}`);
            removed = true;
          } catch (e2) { log(`OpenCode credential cleanup failed (${conn.id}): ${e2?.message || e2}`); }
        }
        // Back off so a broken credential never spams the log on every sync.
        ocSync.failed.set(conn.id, { until: Date.now() + (revoked ? 30 : 5) * 60 * 1000, message: msg });
        log(`opencode credential ${removed ? "removed" : "resolve failed"} (${conn.id}${conn.label ? ` ${conn.label}` : ""}): ${msg}`);
        continue;
      }
      if (!value || value.type !== "oauth") continue;
      const methodID = value.methodID;
      if (methodID !== "chatgpt-token-sharing" && methodID !== "chatgpt-browser" && methodID !== "chatgpt-headless") continue;
      const meta = value.metadata || {};
      const id = `oc-${conn.id}`;
      seen.add(id);
      const email = typeof meta.email === "string" ? meta.email : "";
      const label = email || conn.label || id;
      const acc = accounts.get(id) || {
        id, file: `opencode:${conn.id}`, format: "opencode", fileStamp: "",
        accountId: "", email: "", planType: "", accessToken: "", refreshToken: "", idToken: "",
        expiresAt: 0, lastRefresh: null, needsLogin: false, needsLoginReason: null,
        cooldownUntil: 0, cooldownReason: null, quota: null, lastUsedAt: 0,
      };
      const isNew = !accounts.has(id);
      acc.label = label;
      acc.email = email;
      applySavedQuota(acc);
      acc.planType = meta.plan_type || acc.planType || "";
      acc.accessToken = value.access || acc.accessToken;
      acc.refreshToken = value.refresh || acc.refreshToken;
      acc.expiresAt = Number(value.expires) || acc.expiresAt || (Date.now() + 3600_000);
      acc.clientID = meta.clientID || acc.clientID || "";
      acc.scopes = Array.isArray(meta.scopes) ? meta.scopes : acc.scopes || [];
      acc.methodID = methodID;
      acc.opencodeMethod = methodID;
      acc.opencodeCredentialId = conn.id;
      acc.connection = conn;
      acc.accountId = methodID === "chatgpt-token-sharing" ? "" : (meta.accountID || acc.accountId || "");
      acc.needsLogin = false;
      acc.needsLoginReason = null;
      if (isNew) {
        accounts.set(id, acc);
        log(`opencode identity loaded: ${label} (${methodID}, ${conn.id})`);
      }
    }
    for (const [id, acc] of [...accounts]) {
      if (acc.format === "opencode" && !seen.has(id)) {
        accounts.delete(id);
        log(`opencode identity removed: ${acc.label}`);
      }
    }
    for (const id of [...ocSync.failed.keys()]) {
      if (!conns.some((c) => c && c.id === id)) ocSync.failed.delete(id);
    }
  })().finally(() => { ocSync.promise = null; });
  return ocSync.promise;
}

async function refreshTokenSharing(acc) {
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: acc.clientID || "",
    refresh_token: acc.refreshToken || "",
    resource: "https://api.openai.com/v1",
  });
  let res;
  try {
    res = await fetch(OPENCODE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "User-Agent": "opencode" },
      body: form.toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) { throw new RefreshError(`ChatGPT token-sharing refresh network error: ${e?.message || e}`, { fatal: false }); }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    const j = safeParseJson(text);
    const code = j?.error?.code || j?.error || j?.code || null;
    const desc = j?.error_description || j?.error?.message || text.slice(0, 200);
    const fatal = res.status === 400 || res.status === 401;
    throw new RefreshError(`ChatGPT token-sharing refresh failed (${res.status}${code ? ` ${code}` : ""}): ${desc}`, { code: typeof code === "string" ? code : null, fatal, status: res.status });
  }
  const j = safeParseJson(text);
  if (!isPlainObject(j) || !j.access_token) throw new RefreshError("ChatGPT token-sharing refresh response missing access_token", { fatal: false });
  acc.accessToken = j.access_token;
  if (typeof j.refresh_token === "string" && j.refresh_token.trim()) acc.refreshToken = j.refresh_token;
  const expiresIn = Number(j.expires_in);
  acc.expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : (decodeJwtClaims(j.access_token)?.exp ? decodeJwtClaims(j.access_token).exp * 1000 : Date.now() + 3600_000);
  acc.needsLogin = false;
  acc.needsLoginReason = null;
  return acc.accessToken;
}

async function resolveOpenCodeToken(acc, { force = false } = {}) {
  const ctx = globalThis.__codexProxyPluginCtx;
  if (ctx?.integration?.connection?.resolve && acc.opencodeCredentialId) {
    const conn = acc.connection || { type: "credential", id: acc.opencodeCredentialId, label: acc.label || "OpenAI", method: "oauth" };
    try {
      // OpenCode's own resolve() refreshes the OAuth credential through the
      // integration's refresh logic when it is stale, so the two never diverge.
      const r = await ctx.integration.connection.resolve(conn);
      const v = r?.data ?? r;
      if (v && v.type === "oauth" && v.access) {
        acc.accessToken = v.access;
        if (v.refresh) acc.refreshToken = v.refresh;
        if (Number(v.expires) > 0) acc.expiresAt = Number(v.expires);
        const meta = v.metadata || {};
        if (typeof meta.email === "string" && meta.email) { acc.email = meta.email; acc.label = meta.email; }
        if (typeof meta.clientID === "string") acc.clientID = meta.clientID;
        if (Array.isArray(meta.scopes)) acc.scopes = meta.scopes;
        acc.needsLogin = false;
        acc.needsLoginReason = null;
        return acc.accessToken;
      }
    } catch (e) { log(`opencode credential resolve failed for ${acc.label}: ${e?.message || e}`); }
  }
  if (!force && acc.accessToken && acc.expiresAt > Date.now() + REFRESH_MARGIN_MS) return acc.accessToken;
  if (acc.opencodeMethod === "chatgpt-token-sharing") {
    if (!acc.clientID || !acc.refreshToken) throw new RefreshError(`ChatGPT connection ${acc.label} has no client ID / refresh token; sign in again`, { fatal: true });
    return refreshTokenSharing(acc);
  }
  // Legacy Codex browser/device credential: fall back to the standard Codex refresh flow.
  return performRefresh(acc);
}

async function pollOpenCodeOAuth(attemptID, q = "") {
  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    await sleep(2000);
    let st;
    try {
      st = await opencodeApiRequest("GET", `/api/integration/openai/connect/oauth/${encodeURIComponent(attemptID)}${q ? `?${q}` : ""}`);
    } catch (e) {
      const msg = String(e?.message || e);
      log(`OpenCode OAuth status error: ${msg}`);
      // A cancelled/expired attempt (404 not found) will never complete — stop polling.
      if (/\(404\)|not found/i.test(msg)) return;
      continue;
    }
    const d = st?.data ?? st;
    if (!d || !d.status) continue;
    if (d.status === "complete") {
      await syncOpenCodeIdentities({ force: true });
      log(`OpenCode OAuth complete — identities: ${[...accounts.values()].filter((a) => a.format === "opencode").map((a) => a.label).join(", ") || "none"}`);
      // Immediately start the emulated Codex OAuth for the account just added so
      // its 5h/Weekly plan quota works right away.
      await refreshAllQuotas();
      return;
    }
    if (d.status === "failed" || d.status === "expired") {
      const msg = String(d.message || d.error || d.status);
      log(`OpenCode OAuth ${d.status}: ${msg}`);
      pushRecentError({ kind: "oauth", status: d.status === "expired" ? 408 : 400, detail: `OpenCode OAuth ${d.status}: ${msg}`.slice(0, 200) });
      return;
    }
  }
  log("OpenCode OAuth poll timed out");
}

// "Add account": use OpenCode's own ChatGPT OAuth flow (the same endpoint its
// Add OAuth button calls), then fall back to `codex login` if unavailable.
async function startOpenCodeOAuth() {
  const svc = readOpenCodeService();
  if (!svc) throw new Error("OpenCode service.json not found");
  const dir = globalThis.__codexProxyPluginCtx?.location?.directory || "";
  const q = opencodeLocationQuery(dir);
  const started = await opencodeApiRequest("POST", `/api/integration/openai/connect/oauth${q ? `?${q}` : ""}`, { methodID: "chatgpt-token-sharing" });
  const attempt = started?.data ?? started;
  if (!attempt?.attemptID || !attempt?.url) throw new Error("OpenCode OAuth did not return an authorization URL");
  openExternalUrl(attempt.url);
  log(`started OpenCode OAuth (openai/chatgpt-token-sharing) attempt ${attempt.attemptID} at ${dir || "(default)"}`);
  // Poll with the exact same location query used to create the attempt: OpenCode
  // keeps OAuth attempts per location, and setup(ctx) runs once per location.
  pollOpenCodeOAuth(attempt.attemptID, q).catch((e) => log(`OpenCode OAuth poll failed: ${e?.message || e}`));
  return {
    ok: true, started: true, via: "opencode", attemptID: attempt.attemptID, url: attempt.url, directory: dir,
    instructions: attempt.instructions || "Complete authorization in your browser.",
    message: "ChatGPT sign-in opened in your browser — the new account appears here automatically.",
  };
}

async function addAccount() {
  try {
    return await startOpenCodeOAuth();
  } catch (e) {
    log(`OpenCode OAuth start failed (${e?.message || e}); falling back to emulated Codex OAuth`);
    if (!process.env.CODEX_PROXY_CODEX_BIN) {
      try {
        const r = await startCodexOAuthFlow("account");
        return { ...r, message: `OpenCode OAuth unavailable (${e?.message || e}); ${r.message}` };
      } catch (e2) { log(`emulated Codex OAuth failed to start: ${e2?.message || e2}`); }
    }
    const fallback = startCodexLogin();
    if (fallback.started) fallback.message = `OpenCode OAuth failed (${e?.message || e}); started Codex CLI login instead.`;
    return fallback;
  }
}

// Verify OpenCode's selection before changing the dashboard or session pins.
async function activateCredential(target, ctx = globalThis.__codexProxyPluginCtx) {
  if (!target.opencodeCredentialId) return true;
  try {
    await ctx.credential.activate({ credentialID: target.opencodeCredentialId });
    if (ctx.integration?.connection?.active && (await activeOpenAIId(ctx)) !== target.id) {
      throw new Error("OpenCode did not confirm the new active credential");
    }
    return true;
  } catch (e) {
    log(`opencode credential activate failed: ${e?.message || e}`);
    return false;
  }
}

function commitActiveAccount(target, sessionID) {
  const now = Date.now();
  activeAccount.id = target.id;
  for (const [sid, s] of sessions) {
    if (sid === sessionID || now - s.last <= SESSION_LIVE_MS) setPin(sid, target.id);
  }
  if (sessionID && !sessions.has(sessionID)) setPin(sessionID, target.id);
  stateDirty = true;
  saveStateNow();
}

async function setActiveAccount(id) {
  ensureAccountsFresh();
  await syncOpenCodeIdentities({ force: true });
  const visible = visibleAccounts();
  const target = visible.find((a) => a.id === id || a.label === id || a.email === id) || visibleAccountFor(id);
  if (!target) return { ok: false, error: "not_found", message: `Account ${id} not found` };
  const now = Date.now();
  if (!selectableAccount(target, now)) {
    if (quotaExhausted(target, now)) return { ok: false, error: "quota_reached", message: "Account quota reached. Wait for the reset." };
    if (target.needsLogin) return { ok: false, error: "needs_login", message: "Sign in before activating this account." };
    return { ok: false, error: "cooling", message: "Account is cooling down." };
  }
  if (!await activateCredential(target)) {
    return { ok: false, error: "activation_failed", message: "Could not activate OpenCode credential" };
  }
  commitActiveAccount(target);
  const ordinal = visible.findIndex((a) => a.id === target.id) + 1;
  log(`active account set: ${target.label} (${target.id})`);
  return { ok: true, active: target.id, label: target.label, message: `Active account set to acc${ordinal || 1}` };
}

// Switch the active account to the next identity (in visible acc1, acc2, … order,
// wrapping around) that is usable and has quota left. Prefers accounts with a
// known quota reading; falls back to any usable account. Used automatically when
// the active account hits the quota threshold or a usage-limit error, and by the
// switch API (POST /accounts {"switch": true} / POST /switch).
async function rotateActiveAccount(reason = "quota", { sessionID = "", expectedId = "", nativeCtx = null } = {}) {
  ensureAccountsFresh();
  if (!nativeCtx) await syncOpenCodeIdentities({ force: true });
  const vis = visibleAccounts();
  if (!vis.length) return { ok: false, error: "no_accounts", message: "No accounts available" };
  const now = Date.now();
  const currentId = nativeCtx ? expectedId : (visibleAccountFor(activeAccount.id) || vis[0]).id;
  if (!nativeCtx && expectedId && expectedId !== currentId) return { ok: false, error: "already_switched" };
  const currentIdx = vis.findIndex((a) => a.id === currentId);
  const start = currentIdx >= 0 ? currentIdx + 1 : 0;
  const ordered = [...vis.slice(start), ...vis.slice(0, start)].filter((a) => a.id !== currentId);
  const canUse = (a) => selectableAccount(a, now) && (!nativeCtx || a.opencodeCredentialId);
  let next = ordered.find((a) => canUse(a) && a.quota && a.quota.primaryUsedPercent != null);
  if (!next) next = ordered.find(canUse);
  if (!next) return { ok: false, error: "no_available_account", message: "No other account with available quota" };
  if (!await activateCredential(next, nativeCtx || globalThis.__codexProxyPluginCtx)) {
    return { ok: false, error: "activation_failed", message: "Could not activate OpenCode credential" };
  }
  commitActiveAccount(next, sessionID);
  const fromAcc = currentIdx >= 0 ? vis[currentIdx] : null;
  const fromOrdinal = currentIdx >= 0 ? currentIdx + 1 : 0;
  const toOrdinal = vis.findIndex((a) => a.id === next.id) + 1;
  const q = fromAcc?.quota;
  const detail = q ? ` [5h ${q.primaryUsedPercent ?? "?"}% / wk ${q.secondaryUsedPercent ?? "?"}%]` : "";
  log(`active account switched (${reason}): acc${fromOrdinal || "?"} ${fromAcc?.label || "?"}${detail} -> acc${toOrdinal} ${next.label} (${next.id})`);
  return { ok: true, active: next.id, label: next.label, from: currentId, reason, message: `Switched to acc${toOrdinal}` };
}

const autoSwitchState = (globalThis.__codexProxyAutoSwitch ||= { promise: null });

// If the active account reaches its quota threshold (5h or weekly),
// switch active to the next account that still has quota.
async function maybeRotateActiveFromQuota(reason = "quota") {
  if (autoSwitchState.promise) return autoSwitchState.promise;
  autoSwitchState.promise = (async () => {
    const vis = visibleAccounts();
    const current = visibleAccountFor(activeAccount.id) || vis[0];
    if (!current || !quotaExhausted(current)) return null;
    const idx = vis.findIndex((a) => a.id === current.id);
    const q = current.quota || {};
    log(`active account acc${idx + 1} ${current.label} reached quota (5h ${q.primaryUsedPercent ?? "?"}% / wk ${q.secondaryUsedPercent ?? "?"}%)`);
    return await rotateActiveAccount(reason, { expectedId: current.id });
  })().catch((e) => { log(`auto-switch check failed: ${e?.message || e}`); return null; })
    .finally(() => { autoSwitchState.promise = null; });
  return autoSwitchState.promise;
}

// OpenCode can surface a plan limit as an HTTP 200 stream error. Native
// `openai` requests never pass through handleResponses. Attribute the error
// to the step's credential, even if another session has switched since then.
const nativeLimits = (globalThis.__codexProxyNativeLimits ||= {
  steps: new Map(), pending: Promise.resolve(), subscribers: new Set(), controller: null,
});

async function activeOpenAIId(ctx) {
  const value = await ctx.integration.connection.active("openai");
  const conn = value?.data ?? value;
  return conn?.type === "credential" && conn.method === "oauth" ? `oc-${conn.id}` : null;
}

function isNativePlanLimit(error) {
  return error?.type === "provider.chatgpt-limit" ||
    /subscription_sharing_usage_limit_exceeded|chatgpt usage limit reached/i.test(error?.message || "") ||
    /^(subscription_sharing_usage_limit_exceeded|usage_limit_reached)$/.test(safeParseJson(error?.response?.body)?.error?.code);
}

function handleNativeLimit(ctx, step, error) {
  if (step.recovery) return step.recovery;
  step.recovery = nativeLimits.pending.then(async () => {
    if (ocSync.promise || !accounts.has(step.account)) await syncOpenCodeIdentities({ force: true });
    const failed = visibleAccountFor(step.account);
    if (!failed?.opencodeCredentialId) return false;
    const body = safeParseJson(error.response?.body);
    const detail = body?.error || body?.response?.error;
    markQuotaReached(failed, "provider.chatgpt-limit", {
      message: detail?.message || error.message,
      cooldownUntil: rateLimitCooldown(detail, body, error.response?.headers),
    });
    if (autoSwitchState.promise) await autoSwitchState.promise;
    const activeId = await activeOpenAIId(ctx);
    if (!activeId) return false;
    const current = visibleAccountFor(activeId);
    if (!current) return false;
    // A concurrent step or a manual action already moved away from this account.
    if (current.id !== failed.id) {
      if (!selectableAccount(current)) return false;
      if (activeAccount.id === failed.id) commitActiveAccount(current, step.sessionID);
      return true;
    }
    const result = await rotateActiveAccount("native_usage_limit", {
      nativeCtx: ctx, expectedId: failed.id, sessionID: step.sessionID,
    });
    if (!result.ok) log(`native OpenAI limit: ${result.error}`);
    return result.ok;
  }).catch((e) => {
    log(`native OpenAI limit handling failed: ${e?.message || e}`);
    return false;
  });
  nativeLimits.pending = step.recovery;
  return step.recovery;
}

function trackNativeStep(sessionID, account) {
  const step = { sessionID, account };
  nativeLimits.steps.set(sessionID, step);
  if (nativeLimits.steps.size > 2048) nativeLimits.steps.delete(nativeLimits.steps.keys().next().value);
  return step;
}

function nativeStepEvent(ctx, event) {
  const data = event.data;
  if (!data?.sessionID || !data.assistantMessageID) return;
  const steps = nativeLimits.steps;
  let step = steps.get(data.sessionID);
  if (event.type === "session.step.started") {
    if (data.model?.providerID !== "openai" || !data.credentialID) {
      steps.delete(data.sessionID);
      return;
    }
    const account = `oc-${data.credentialID}`;
    if (step?.account !== account || (step.message && step.message !== data.assistantMessageID)) {
      step = trackNativeStep(data.sessionID, account);
    }
    step.message = data.assistantMessageID;
    return;
  }
  if (step?.message !== data.assistantMessageID) return;
  if (event.type === "session.step.first-token") {
    step.outputStarted = true;
    return;
  }
  if (event.type === "session.step.failed" && isNativePlanLimit(data.error)) {
    // Terminal failures can bypass retry policy. Still switch for the next turn.
    void handleNativeLimit(ctx, step, data.error);
  }
  steps.delete(data.sessionID);
}

function watchNativeSteps() {
  const ctx = nativeLimits.subscribers.values().next().value;
  if (!ctx || nativeLimits.controller) return;
  const controller = new AbortController();
  nativeLimits.controller = controller;
  const types = ["session.step.started", "session.step.first-token", "session.step.failed", "session.step.ended"];
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({ types, signal: controller.signal })) {
        nativeStepEvent(ctx, event);
      }
    } catch (e) {
      if (!controller.signal.aborted) log(`native OpenAI event subscription failed: ${e?.message || e}`);
    } finally {
      if (nativeLimits.controller === controller) {
        nativeLimits.controller = null;
        if (nativeLimits.subscribers.size) setTimeout(watchNativeSteps, 1000).unref?.();
      }
    }
  })();
}

async function installNativeLimitHooks(ctx) {
  if (!ctx?.event?.subscribe || !ctx.session?.hook || !ctx.credential?.activate || !ctx.integration?.connection?.active) return;
  const scope = { providerID: "openai" };
  // OpenCode 2.6 can defer step.started until AFTER retry policy runs if the
  // provider failed before emitting output. Take a snapshot before dispatch.
  const request = await ctx.session.hook("model.request", async (event) => {
    if (event.kind !== "primary" || event.model?.providerID !== "openai") return;
    nativeLimits.steps.delete(event.sessionID);
    try {
      const account = await activeOpenAIId(ctx);
      if (account) {
        trackNativeStep(event.sessionID, account);
        if (!nativeLimits.observed) {
          nativeLimits.observed = true;
          log("native OpenAI request tracking active");
        }
      }
    } catch (e) { log(`native OpenAI account lookup failed: ${e?.message || e}`); }
  }, scope);
  const registration = await ctx.session.hook("retry", async (event) => {
    if (event.model?.providerID !== "openai" || !isNativePlanLimit(event.error)) return;
    const step = nativeLimits.steps.get(event.sessionID);
    if (!step) return;
    event.decision = { retry: false };
    if (step.recovery) return;
    const switched = await handleNativeLimit(ctx, step, event.error);
    if (switched && !step.outputStarted && event.attempt === 2) {
      event.decision = { retry: true, delay: 0 };
    }
  }, scope).catch(async (e) => { await request.dispose(); throw e; });
  nativeLimits.subscribers.add(ctx);
  watchNativeSteps();
  if (nativeLimits.subscribers.size === 1) log("native OpenAI usage-limit hooks registered");
  return async () => {
    const owner = nativeLimits.subscribers.values().next().value === ctx;
    nativeLimits.subscribers.delete(ctx);
    if (owner) {
      nativeLimits.controller?.abort();
      nativeLimits.controller = null;
      watchNativeSteps();
    }
    if (!nativeLimits.subscribers.size) nativeLimits.steps.clear();
    await Promise.all([request.dispose(), registration.dispose()]);
  };
}

// "Logout": remove one identity. OpenCode OAuth credentials are revoked and
// deleted through OpenCode's own API; file identities are removed from disk
// (the live Codex login is cleared with `codex logout` when the CLI is found).
async function logoutAccount(id) {
  ensureAccountsFresh();
  await syncOpenCodeIdentities({ force: true });
  const target = accounts.get(id) || [...accounts.values()].find((a) => a.id === id || a.label === id || a.email === id);
  if (!target) return { ok: false, error: "not_found", message: `Account ${id} not found` };
  // Logging out an account removes every credential for it: OpenCode OAuth
  // credential(s), the live Codex login and cached copies sharing its email.
  const key = canonicalAccountKey(target);
  const group = [...accounts.values()].filter((a) => a.id === target.id || canonicalAccountKey(a) === key);
  const removedIds = new Set();
  const errors = [];
  const removeCachedCopiesFor = (accId) => {
    try {
      for (const name of fs.readdirSync(IDENTITIES_DIR)) {
        if (!name.toLowerCase().endsWith(".json")) continue;
        const f = path.join(IDENTITIES_DIR, name);
        const p = parseAccountFile(f);
        if (p && p.id === accId) { try { fs.unlinkSync(f); } catch {} }
      }
    } catch {}
  };
  for (const acc of group) {
    if (removedIds.has(acc.id)) continue;
    if (acc.format === "opencode") {
      try {
        const form = new URLSearchParams({ token: acc.refreshToken || "", token_type_hint: "refresh_token", client_id: acc.clientID || "" });
        await fetch(OPENCODE_REVOKE_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "opencode" },
          body: form.toString(),
          signal: AbortSignal.timeout(8000),
        }).catch(() => {});
      } catch {}
      try {
        const q = opencodeLocationQuery();
        const credId = acc.opencodeCredentialId || acc.id.replace(/^oc-/, "");
        await opencodeApiRequest("DELETE", `/api/credential/${encodeURIComponent(credId)}${q ? `?${q}` : ""}`);
      } catch (e) {
        const msg = String(e?.message || e);
        log(`OpenCode credential delete failed for ${acc.label}: ${msg}`);
        errors.push(msg);
        continue;
      }
      accounts.delete(acc.id);
      removedIds.add(acc.id);
      log(`logged out OpenCode identity ${acc.label}`);
      continue;
    }
    if (path.resolve(acc.file) === PRIMARY_AUTH_FILE) {
      const bin = findCodexBinary();
      let done = false;
      if (bin) {
        try { const r = spawnSync(bin, ["logout"], { timeout: 8000, windowsHide: true }); done = r.status === 0; } catch {}
      }
      if (!done) { try { fs.unlinkSync(acc.file); done = true; } catch {} }
    } else {
      try { fs.unlinkSync(acc.file); } catch {}
    }
    removeCachedCopiesFor(acc.id);
    accounts.delete(acc.id);
    removedIds.add(acc.id);
    log(`logged out identity ${acc.label} (${acc.file})`);
  }
  for (const [sid, p] of [...pins]) if (removedIds.has(p.account)) pins.delete(sid);
  if (removedIds.has(activeAccount.id)) activeAccount.id = null;
  saveStateNow();
  if (!removedIds.size) return { ok: false, error: errors[0] || "logout failed", message: `Could not log out ${target.label}: ${errors[0] || "unknown error"}` };
  return { ok: true, loggedOut: target.id, removed: removedIds.size, label: target.label, message: `Logged out ${target.label}` };
}

function ensureAccountsFresh({ force = false } = {}) {
  const now = Date.now();
  if (!force && now - lastAccountScan < (accounts.size ? 3000 : 0)) return;
  lastAccountScan = now;
  const files = collectAccountFiles();
  const seenFiles = new Set(files);
  const seenAccounts = new Set();

  // Drop accounts whose source file disappeared (OpenCode-managed identities are
  // refreshed by syncOpenCodeIdentities, not by files).
  for (const [id, acc] of [...accounts]) {
    if (acc.format === "opencode") continue;
    if (!seenFiles.has(acc.file)) {
      accounts.delete(id);
      log(`account removed (file gone): ${acc.label} (${acc.file})`);
    }
  }

  for (const file of files) {
    const stamp = stampOf(file);
    if (!stamp) continue;
    // existing account for this file?
    let existing = null;
    for (const acc of accounts.values()) if (acc.file === file) { existing = acc; break; }
    if (existing) {
      if (!force && existing.fileStamp === stamp) {
        if (!seenAccounts.has(existing.id)) seenAccounts.add(existing.id);
        continue;
      }
      const parsed = parseAccountFile(file);
      if (!parsed) continue;
      if (parsed.id === existing.id) {
        adoptFileFields(existing, parsed);
        existing.fileStamp = stamp;
        if (!seenAccounts.has(existing.id)) seenAccounts.add(existing.id);
        continue;
      }
      // The path now holds a different ChatGPT identity (e.g. ~/.codex/auth.json was
      // switched by logging into another account). Preserve the previous identity in the
      // plugin's identity cache so both stay usable, then adopt the new one.
      const cachedTo = cacheIdentity(existing);
      log(`identity changed in ${path.basename(file)}: cached ${existing.label}${cachedTo ? ` (${path.basename(cachedTo)})` : ""}, now ${parsed.label}`);
      accounts.delete(existing.id);
      if (!seenAccounts.has(parsed.id)) {
        seenAccounts.add(parsed.id);
        const prev = accounts.get(parsed.id);
        if (prev) {
          adoptFileFields(prev, parsed);
          prev.file = parsed.file;
          prev.format = parsed.format;
          prev.fileStamp = parsed.fileStamp;
        } else {
          accounts.set(parsed.id, parsed);
          log(`account loaded: ${parsed.label} (${parsed.planType}) from ${parsed.file}`);
        }
      }
      continue;
    }
    const parsed = parseAccountFile(file);
    if (!parsed) continue;
    // dedupe the same OpenAI account across multiple source files (first priority wins:
    // ~/.codex/auth.json first, then extra dirs / cached identities, then CLIProxyAPI files)
    if (seenAccounts.has(parsed.id)) continue;
    seenAccounts.add(parsed.id);
    const prev = accounts.get(parsed.id);
    if (prev) {
      adoptFileFields(prev, parsed);
      prev.file = parsed.file;
      prev.format = parsed.format;
      prev.fileStamp = parsed.fileStamp;
    } else {
      accounts.set(parsed.id, parsed);
      log(`account loaded: ${parsed.label} (${parsed.planType}) from ${parsed.file}`);
    }
  }
  for (const acc of accounts.values()) applySavedQuota(acc);
}

function adoptFileFields(acc, parsed) {
  // Adopt tokens from disk if they actually changed (e.g. Codex CLI refreshed them),
  // or if the account had been flagged as needing login (a fresh login fixes it).
  const changed = parsed.accessToken !== acc.accessToken || parsed.refreshToken !== acc.refreshToken;
  if (changed || acc.needsLogin) {
    acc.accessToken = parsed.accessToken;
    acc.refreshToken = parsed.refreshToken;
    acc.idToken = parsed.idToken || acc.idToken;
    acc.expiresAt = parsed.expiresAt;
    acc.accountId = parsed.accountId || acc.accountId;
    acc.email = parsed.email || acc.email;
    acc.planType = parsed.planType || acc.planType;
    acc.lastRefresh = parsed.lastRefresh || acc.lastRefresh;
    acc.label = parsed.label || acc.label;
    acc.needsLogin = false;
    acc.needsLoginReason = null;
    if (changed) log(`account tokens adopted from disk: ${acc.label}`);
  }
  acc.format = parsed.format || acc.format;
  acc.clientID = parsed.clientID || acc.clientID || "";
  acc.tokenURL = parsed.tokenURL || acc.tokenURL || "";
}

function persistAccount(acc) {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(acc.file, "utf8")); } catch {}
  if (!isPlainObject(raw)) raw = {};
  const iso = new Date().toISOString();
  if (acc.format === "codex") {
    raw.auth_mode = raw.auth_mode || "chatgpt";
    if (!isPlainObject(raw.tokens)) raw.tokens = {};
    raw.tokens.access_token = acc.accessToken;
    if (acc.refreshToken) raw.tokens.refresh_token = acc.refreshToken;
    if (acc.idToken) raw.tokens.id_token = acc.idToken;
    if (acc.accountId) raw.tokens.account_id = acc.accountId;
    raw.last_refresh = iso;
  } else {
    raw.type = raw.type || "codex";
    raw.access_token = acc.accessToken;
    if (acc.refreshToken) raw.refresh_token = acc.refreshToken;
    if (acc.idToken) raw.id_token = acc.idToken;
    if (acc.accountId) raw.account_id = acc.accountId;
    if (acc.email) raw.email = acc.email;
    if (acc.planType) raw.plan_type = acc.planType;
    raw.last_refresh = iso;
    raw.expired = new Date(acc.expiresAt).toISOString();
  }
  atomicWriteFile(acc.file, JSON.stringify(raw, null, 2) + "\n");
  acc.fileStamp = stampOf(acc.file);
}

const REFRESH_FATAL_CODES = new Set([
  "refresh_token_reused", "refresh_token_expired", "refresh_token_invalidated",
  "token_revoked", "invalid_grant", "invalid_client", "invalid_request", "refresh_token_missing",
]);

class RefreshError extends Error {
  constructor(message, { code = null, fatal = false, status = 0 } = {}) {
    super(message);
    this.name = "RefreshError";
    this.code = code;
    this.fatal = fatal;
    this.status = status;
  }
}

async function performRefresh(acc, { skipAdopt = false } = {}) {
  // Someone else (Codex CLI/app) may have refreshed this file already: adopt it first.
  // A forced refresh (e.g. after a 401) skips this and really hits the token endpoint.
  if (!skipAdopt) {
    try {
      const parsed = parseAccountFile(acc.file);
      if (parsed && parsed.accessToken && parsed.accessToken !== acc.accessToken && parsed.expiresAt > Date.now() + 30_000) {
        adoptFileFields(acc, parsed);
        log(`adopted externally refreshed token for ${acc.label}`);
        return acc.accessToken;
      }
      if (parsed && parsed.accessToken === acc.accessToken && parsed.expiresAt > Date.now() + 30_000) {
        acc.expiresAt = parsed.expiresAt;
        return acc.accessToken;
      }
    } catch {}
  }
  if (!acc.refreshToken) {
    throw new RefreshError(`account ${acc.label} has no refresh_token; sign in again with codex login`, { code: "refresh_token_missing", fatal: true });
  }
  const form = new URLSearchParams({
    client_id: acc.clientID || CLIENT_ID,
    grant_type: "refresh_token",
    refresh_token: acc.refreshToken,
    // Only the Codex CLI client documents a scope for its refresh endpoint.
    ...(acc.clientID ? {} : { scope: "openid profile email" }),
  });
  let res;
  try {
    res = await fetch(acc.tokenURL || TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: form.toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new RefreshError(`token refresh network error: ${e?.message || e}`, { fatal: false });
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    const j = safeParseJson(text);
    const err = (j && (j.error?.code || j.error || j.code)) || "";
    const code = typeof err === "string" ? err : (err.code || err.type || "");
    const desc = j?.error_description || j?.error?.message || j?.error || text.slice(0, 300);
    const fatal = res.status === 400 || res.status === 401 || REFRESH_FATAL_CODES.has(code);
    // Another process may have won the refresh race — re-read the file before failing fatally.
    if (fatal) {
      try {
        const parsed = parseAccountFile(acc.file);
        if (parsed && parsed.accessToken && parsed.accessToken !== acc.accessToken && parsed.expiresAt > Date.now() + 30_000) {
          adoptFileFields(acc, parsed);
          acc.needsLogin = false;
          acc.needsLoginReason = null;
          log(`refresh race: adopted newer file token for ${acc.label}`);
          return acc.accessToken;
        }
      } catch {}
    }
    throw new RefreshError(`token refresh failed (${res.status}${code ? ` ${code}` : ""}): ${typeof desc === "string" ? desc : JSON.stringify(desc)}`, {
      code: typeof code === "string" ? code : null,
      fatal,
      status: res.status,
    });
  }
  const j = safeParseJson(text);
  if (!isPlainObject(j) || typeof j.access_token !== "string" || !j.access_token.trim()) {
    throw new RefreshError("token refresh response missing access_token", { fatal: false });
  }
  const claims = decodeJwtClaims(j.id_token);
  const authInfo = (claims && claims["https://api.openai.com/auth"]) || {};
  acc.idToken = j.id_token || acc.idToken;
  acc.accessToken = j.access_token;
  // OAuth refresh responses may omit the refresh token when it didn't rotate.
  if (typeof j.refresh_token === "string" && j.refresh_token.trim()) acc.refreshToken = j.refresh_token;
  if (authInfo.chatgpt_account_id) acc.accountId = authInfo.chatgpt_account_id;
  if (claims?.email) acc.email = claims.email;
  if (authInfo.chatgpt_plan_type) acc.planType = authInfo.chatgpt_plan_type;
  acc.label = acc.email || acc.label;
  const exp = Number.isFinite(Number(j.expires_in)) && Number(j.expires_in) > 0
    ? Date.now() + Number(j.expires_in) * 1000
    : (decodeJwtClaims(j.access_token)?.exp ? decodeJwtClaims(j.access_token).exp * 1000 : Date.now() + 3600_000);
  const atExp = decodeJwtClaims(j.access_token)?.exp;
  acc.expiresAt = atExp ? atExp * 1000 : exp;
  acc.lastRefresh = new Date().toISOString();
  acc.needsLogin = false;
  acc.needsLoginReason = null;
  persistAccount(acc);
  usage.refreshed++;
  log(`refreshed account ${acc.label} (expires ${new Date(acc.expiresAt).toISOString()})`);
  return acc.accessToken;
}

async function getFreshToken(acc, { force = false } = {}) {
  if (acc.format === "opencode") return resolveOpenCodeToken(acc, { force });
  if (!force && acc.accessToken && acc.expiresAt > Date.now() + REFRESH_MARGIN_MS) return acc.accessToken;
  let p = refreshing.get(acc.id);
  if (!p) {
    p = performRefresh(acc, { skipAdopt: force }).finally(() => refreshing.delete(acc.id));
    refreshing.set(acc.id, p);
  }
  try {
    return await p;
  } catch (e) {
    if (e instanceof RefreshError && e.fatal) {
      acc.needsLogin = true;
      acc.needsLoginReason = e.message;
      log(`account ${acc.label} needs login: ${e.message}`);
    }
    throw e;
  }
}

function epochMs(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? (n > 10_000_000_000 ? n : n * 1000) : 0;
}

// The OAuth and Codex logins for one email may each report only one window.
// Keep them on the same snapshot so a partial poll can't erase the other one.
function applySavedQuota(acc) {
  if (!acc?.email) return;
  const saved = quotaByEmail[acc.email.toLowerCase()];
  if (saved && (!acc.quota || (saved.updatedAt || 0) >= (acc.quota.updatedAt || 0))) {
    saved.updatedAt ||= Date.now();
    if (saved.primaryUsedPercent != null) saved.primaryObservedAt ||= saved.updatedAt;
    if (saved.secondaryUsedPercent != null) saved.secondaryObservedAt ||= saved.updatedAt;
    acc.quota = saved;
  }
}

function saveQuota(acc, now) {
  acc.quota.updatedAt = now;
  if (!acc.email) return;
  const key = acc.email.toLowerCase();
  quotaByEmail[key] = acc.quota;
  for (const other of accounts.values()) {
    if (other.email?.toLowerCase() === key) other.quota = acc.quota;
  }
  scheduleStateSave();
}

function windowReset(q, slot) {
  const observed = q[`${slot}ObservedAt`] || q.updatedAt;
  return Number(q[`${slot}ResetAt`]) || (observed ? Number(observed) + 5 * 60_000 : 0);
}

// Some quota polls report 0/0 with new, full-length windows on every poll.
// A moved reset time alone doesn't invalidate an unexpired reading.
function mergeQuotaWindow(acc, slot, pct, minutes, resetAt, now) {
  if (pct != null && (!Number.isFinite(pct) || pct < 0 || pct > 100)) return false;
  applySavedQuota(acc);
  const q = acc.quota || (acc.quota = {});
  const window = Math.abs(minutes - 10080) < 60 ? "secondary" : Math.abs(minutes - 300) < 5 ? "primary" : slot;
  const used = `${window}UsedPercent`;
  const reset = `${window}ResetAt`;
  const observed = `${window}ObservedAt`;
  const previous = q[used];
  const reached = previous >= 99 && windowReset(q, window) > now;
  const duration = q[`${window}WindowMinutes`] || (window === "primary" ? 300 : 10080);
  const unexpired = (q[reset] || q[observed] + duration * 60_000) > now;
  const placeholder = pct === 0 && previous > 0 && previous < 99 && unexpired;
  if ((reached && (pct == null || pct <= previous)) || placeholder) {
    // A real reset can fill a gap, but a placeholder must never move a deadline.
    if (!q[reset] && pct !== 0 && resetAt > now) {
      q[reset] = resetAt;
      return true;
    }
    return false;
  }
  if (pct == null && previous != null && q[reset]) return false;
  if (minutes > 0) q[`${window}WindowMinutes`] = minutes;
  if (pct != null) {
    q[used] = pct;
    q[observed] = now;
    if (!resetAt && !(q[reset] > now)) delete q[reset];
  }
  if (resetAt && !(reached && q[reset] > now)) q[reset] = resetAt;
  return true;
}

function captureQuota(acc, headers) {
  if (!headers) return;
  const num = (name) => {
    const v = headers[name] ?? headers[name.toLowerCase()];
    if (v == null) return undefined;
    const raw = Array.isArray(v) ? v[0] : v;
    if (raw == null || String(raw).trim() === "") return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };
  const now = Date.now();
  let changed = false;
  for (const slot of ["primary", "secondary"]) {
    const prefix = `x-codex-${slot}-`;
    const pct = num(prefix + "used-percent");
    const minutes = num(prefix + "window-minutes");
    const after = num(prefix + "reset-after-seconds");
    const resetAt = epochMs(num(prefix + "reset-at")) || (after > 0 ? now + after * 1000 : 0);
    if (pct == null && !minutes && !resetAt) continue;
    if (mergeQuotaWindow(acc, slot, pct, minutes, resetAt, now)) changed = true;
  }
  if (!changed && !headers["x-codex-plan-type"] && !headers["x-codex-active-limit"] && headers["x-codex-credits-balance"] == null) return;
  applySavedQuota(acc);
  const q = acc.quota || (acc.quota = {});
  const plan = headers["x-codex-plan-type"];
  if (plan) q.planType = String(Array.isArray(plan) ? plan[0] : plan);
  const activeLimit = headers["x-codex-active-limit"];
  if (activeLimit) q.activeLimit = String(Array.isArray(activeLimit) ? activeLimit[0] : activeLimit);
  const credits = num("x-codex-credits-balance");
  if (credits !== undefined) q.creditsBalance = credits;
  if (changed) saveQuota(acc, now);
}

function captureQuotaWindows(acc, limits, plan) {
  if (!limits) return;
  const now = Date.now();
  let changed = false;
  for (const slot of ["primary", "secondary"]) {
    const w = limits[slot] || limits[`${slot}_window`];
    if (!["number", "string"].includes(typeof w?.used_percent) || String(w.used_percent).trim() === "") continue;
    const minutes = Math.round(w.window_minutes ?? w.limit_window_seconds / 60);
    const resetAt = epochMs(w.reset_at) || (w.reset_after_seconds > 0 ? now + w.reset_after_seconds * 1000 : 0);
    if (mergeQuotaWindow(acc, slot, Number(w.used_percent), minutes, resetAt, now)) changed = true;
  }
  if (typeof plan === "string" && plan) acc.planType ||= plan;
  if (!changed) return;
  if (typeof plan === "string" && plan) acc.quota.planType = plan;
  saveQuota(acc, now);
}

// Codex login accounts can read plan usage directly from ChatGPT's wham/usage
// endpoint (the same data the official client's /status shows). This gives the
// 5-hour and weekly windows even before a request has passed through.
const WHAM_USAGE_URL = process.env.CODEX_PROXY_USAGE_URL === undefined
  ? "https://chatgpt.com/backend-api/wham/usage"
  : process.env.CODEX_PROXY_USAGE_URL;
// The account check the ChatGPT page itself requests: the plan, its trial
// state and when the current subscription or offer ends.
const ACCOUNTS_CHECK_URL = process.env.CODEX_PROXY_ACCOUNTS_URL === undefined
  ? "https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27"
  : process.env.CODEX_PROXY_ACCOUNTS_URL;
const whamState = (globalThis.__codexProxyWham ||= { last: new Map() });

async function refreshWhamQuota(acc, { force = false } = {}) {
  if (!WHAM_USAGE_URL || WHAM_USAGE_URL === "off") return;
  // Legacy Codex OAuth credentials (file or OpenCode chatgpt-browser/headless)
  // and OpenCode's ChatGPT token-sharing sign-in both read wham/usage with
  // their own access token.
  if (!acc || !acc.email || acc.needsLogin) return;
  const tokenSharing = isTokenSharingAccount(acc);
  const saved = browserCookies[acc.id] || {};
  const cookie = saved.cookie || "";
  const bearer = saved.token || "";
  const session = saved.sessionToken || "";
  // A Codex login for the same email already reads usage. Without one, a
  // sign-in that chatgpt.com rejected is retried with backoff (see
  // scheduleUsageRetry); a pasted browser cookie keeps polling meanwhile.
  if (tokenSharing && hasLegacyCredentialFor(acc.email)) return;
  // Usage the signed-in browser tab sends is fresher than any poll.
  if (!force && Date.now() - (acc.usageFedAt || 0) < 3 * 60_000) return;
  if (!force && !cookie && !bearer && !session && acc.usageRetryAt > Date.now()) return;
  const last = whamState.last.get(acc.id) || 0;
  if (!force && Date.now() - last < 60_000) return;
  whamState.last.set(acc.id, Date.now());
  try {
    const token = await getFreshToken(acc);
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      Originator: ORIGINATOR,
      "User-Agent": USER_AGENT_DEFAULT,
      Version: CLIENT_VERSION,
    };
    // Token-sharing connections store no account id; the access token's claims name it.
    const accountId = acc.accountId || (tokenSharing ? chatgptAccountIdFromToken(token) : "");
    if (accountId) headers["ChatGPT-Account-ID"] = accountId;
    let res = await fetch(WHAM_USAGE_URL, { headers, signal: AbortSignal.timeout(15000) });
    if (res.status === 401) {
      // Access token may have been revoked even though its JWT exp is still in the
      // future — force a real refresh-token exchange once, then retry.
      try {
        const fresh = await getFreshToken(acc, { force: true });
        headers.Authorization = `Bearer ${fresh}`;
        res = await fetch(WHAM_USAGE_URL, { headers, signal: AbortSignal.timeout(15000) });
      } catch (e) {
        log(`wham usage 401 refresh failed for ${acc.label}: ${e?.message || e}`);
        return;
      }
    }
    // A sign-in chatgpt.com rejects may still work with the browser's session
    // and cookies. The copied token comes last: ChatGPT invalidates it when
    // the tab gets a new one, while the session lasts for months.
    const attempts = [];
    if (session || cookie) attempts.push(browserUsageHeaders(cookie, accountId, "", session));
    if (bearer) attempts.push(browserUsageHeaders(cookie, accountId, bearer, session), browserUsageHeaders("", accountId, bearer, session));
    let working = headers;
    for (const attempt of attempts) {
      if ((res && res.ok) || !attempt) continue;
      res = await fetch(WHAM_USAGE_URL, { headers: attempt, signal: AbortSignal.timeout(15000) }).catch(() => null);
      working = attempt;
    }
    if (!res || !res.ok) {
      const status = res ? `HTTP ${res.status}${describeUsageError(await res.text().catch(() => ""))}` : "network error";
      if (tokenSharing) scheduleUsageRetry(acc);
      // Token-sharing accounts keep polling; report a lasting failure once.
      if (!tokenSharing || !acc.usageWarned) {
        acc.usageWarned = true;
        log(`usage for ${acc.label} is not readable with the ${cookie ? "sign-in or browser cookie" : "ChatGPT sign-in"}: ${status}`);
      }
      return;
    }
    acc.usageFailures = 0;
    acc.usageRetryAt = 0;
    acc.usageWarned = false;
    await captureEntitlement(acc, working, accountId);
    const j = await res.json().catch(() => null);
    const usable = !!j && typeof j === "object" && (!!j.rate_limit || !!j.plan_type);
    // Only the account's own successful poll confirms a token-sharing account.
    if (tokenSharing) {
      if (usable && !acc.usageConfirmed) log(`plan usage read with the ChatGPT sign-in for ${acc.label}`);
      // Report a response without usage data once per account, not on every poll.
      if (!usable && !acc.usageWarned) {
        acc.usageWarned = true;
        const keys = j && typeof j === "object" ? Object.keys(j).slice(0, 12).join(",") : "none";
        log(`usage response without plan data for ${acc.label} (HTTP ${res.status}, keys: ${keys}${accountId ? "" : ", no account id in token"})`);
      }
      if (usable) acc.usageWarned = false;
      if (usable || !acc.usageConfirmed) acc.usageConfirmed = usable;
    }
    captureQuotaWindows(acc, j?.rate_limit, j?.plan_type);
  } catch (e) {
    log(`wham usage fetch failed for ${acc.label}: ${e?.message || e}`);
  }
}

// The account check lists every workspace of the login: keep the one asked for,
// or the only paid one.
function parseEntitlement(body, accountId) {
  const accounts = isPlainObject(body) && isPlainObject(body.accounts) ? body.accounts : {};
  let entry = accountId ? accounts[accountId] : null;
  if (!isPlainObject(entry)) {
    const paid = Object.values(accounts).filter((e) => isPlainObject(e) && isPlainObject(e.entitlement) && e.entitlement.has_active_subscription);
    entry = paid.length === 1 ? paid[0] : null;
  }
  if (!isPlainObject(entry)) return null;
  const account = isPlainObject(entry.account) ? entry.account : {};
  const ent = isPlainObject(entry.entitlement) ? entry.entitlement : {};
  const sub = isPlainObject(entry.last_active_subscription) ? entry.last_active_subscription : {};
  const ms = (v) => (typeof v === "string" ? Date.parse(v) : Number(v) || 0) || 0;
  const willRenew = sub.will_renew === true;
  // A subscription that will not renew ends on its cancel date; one that
  // renews has no end, only the date of the next renewal.
  return {
    planType: String(account.plan_type || ent.subscription_plan || ""),
    isTrial: account.is_trial === true,
    willRenew,
    endsAt: willRenew ? 0 : ms(ent.cancels_at) || ms(ent.expires_at),
    renewsAt: willRenew ? ms(ent.renews_at) || ms(ent.expires_at) : 0,
    checkedAt: Date.now(),
  };
}

// Reads when the account's plan or offer ends, with the request that read usage.
async function captureEntitlement(acc, headers, accountId) {
  if (!ACCOUNTS_CHECK_URL || ACCOUNTS_CHECK_URL === "off" || !headers) return;
  try {
    const res = await fetch(ACCOUNTS_CHECK_URL, { headers: { ...headers, Accept: "application/json" }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return;
    const next = parseEntitlement(await res.json().catch(() => null), accountId);
    if (!next) return;
    const previous = entitlements[String(acc.email || "").toLowerCase()];
    entitlements[String(acc.email || "").toLowerCase()] = next;
    acc.entitlement = next;
    scheduleStateSave();
    if (next.endsAt && next.endsAt !== previous?.endsAt) {
      const days = Math.ceil((next.endsAt - Date.now()) / 86400_000);
      log(`${next.isTrial ? "trial" : "plan"} for ${acc.label} ends in ${days} days (${new Date(next.endsAt).toISOString()})`);
    }
  } catch (e) { /* the usage reading stands on its own */ }
}

// A rejected ChatGPT sign-in is retried after 5 min, then doubling, up to an hour.
function scheduleUsageRetry(acc) {
  acc.usageFailures = (acc.usageFailures || 0) + 1;
  // A reading the signed-in browser delivered keeps the account confirmed.
  if (!acc.usageFedAt) acc.usageConfirmed = false;
  const wait = Math.min(60, 5 * 2 ** Math.min(4, acc.usageFailures - 1));
  acc.usageRetryAt = Date.now() + wait * 60_000;
  return wait;
}

// The error body may say why chatgpt.com rejected the sign-in.
function describeUsageError(body) {
  const j = safeParseJson(body);
  const detail = j?.detail?.message ?? j?.detail ?? j?.error?.message ?? j?.message;
  return typeof detail === "string" && detail ? ` (${detail.slice(0, 160)})` : "";
}

// A browser cookie stands in for the sign-in when chatgpt.com rejects its token:
// the request then looks like the one the signed-in chatgpt.com tab itself sends.
const BROWSER_COOKIE_MAX = 16 * 1024;

// Accepts a copied `cookie:` header line, a `"cookie": "..."` request snippet or a bare list.
function sanitizeBrowserCookie(raw) {
  let text = isPlainObject(raw) ? (raw.cookie || raw.headers?.cookie || "") : raw;
  if (typeof text !== "string") return "";
  const quoted = /["']cookie["']\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
  if (quoted) text = quoted[1].replace(/\\r?\\n|\\n/g, "").replace(/\\"/g, '"');
  else text = text.replace(/^\s*cookie\s*:\s*/i, "");
  text = text.replace(/\s+/g, " ").trim();
  if (!text || text.length > BROWSER_COOKIE_MAX || !/^[^\s=;]+=[^\s;]+/.test(text)) return "";
  return text;
}

function browserUsageHeaders(cookie, accountId, token = "", sessionToken = "") {
  const device = stableUuid("codex-proxy:browser");
  const cookies = [sessionCookieHeader(sessionToken), cookie].filter(Boolean).join("; ");
  const headers = {
    Accept: "application/json",
    "User-Agent": USER_AGENT_DEFAULT,
    ...(cookies ? { Cookie: cookies } : {}),
    "oai-did": device,
    "oai-device-id": device,
    "oai-language": "en-US",
  };
  if (accountId) headers["ChatGPT-Account-ID"] = accountId;
  // A Codex sign-in token the page script found in the tab.
  if (/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) headers.Authorization = `Bearer ${token}`;
  return headers;
}

// ChatGPT splits its session cookie into numbered parts of about 4 KB; a copy
// of the value from /api/auth/session is sent the same way.
function sessionCookieHeader(sessionToken, name = "__Secure-next-auth.session-token") {
  const value = String(sessionToken || "").trim();
  if (!value) return "";
  const size = 4060 - name.length;
  if (value.length <= size) return `${name}=${value}`;
  const parts = [];
  for (let i = 0; i < value.length; i += size) parts.push(`${name}.${i / size}=${value.slice(i, i + size)}`);
  return parts.join("; ");
}

// A request copied with "Copy as fetch" also carries the token the tab used.
function pastedBearer(raw) {
  if (typeof raw !== "string") return "";
  const m = /["']authorization["']\s*:\s*["']Bearer\s+([\w-]+\.[\w-]+\.[\w-]+)["']/i.exec(raw);
  return m ? m[1] : "";
}

// auth.openai.com answers an unregistered callback address with an
// invalid_authorize_client error; a registered one redirects to the sign-in.
async function rejectsAuthorizeUrl(url) {
  try {
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15000), headers: { "User-Agent": USER_AGENT_DEFAULT } });
    if (res.ok || (res.status >= 300 && res.status < 400)) return false;
    return /invalid_authorize_client/.test(await res.text().catch(() => ""));
  } catch (e) {
    // Without an answer, let the browser show ChatGPT's own page.
    return false;
  }
}

// Saves a cookie pasted from a chatgpt.com tab, or usage the page script
// fetched inside that tab, and reads usage with them right away.
async function setBrowserCookie(id, raw, usage, token = "") {
  ensureAccountsFresh();
  // The page script sends the usage it fetched in the signed-in tab. ChatGPT's
  // session cookie is HttpOnly, so the tab itself is the only thing that can
  // read usage; its response names the account by email.
  let feed = isPlainObject(usage) ? usage : null;
  let pasted = raw;
  let bearer = typeof token === "string" && token.trim() ? token.trim() : "";
  let sessionToken = "";
  let sessionExpires = 0;
  // The cookie box may receive the whole text the page script copied.
  if (typeof raw === "string" && raw.trim().startsWith("{")) {
    const parsed = safeParseJson(raw);
    if (isPlainObject(parsed)) {
      if (!feed && isPlainObject(parsed.usage)) feed = parsed.usage;
      if (typeof parsed.cookie === "string") pasted = parsed.cookie;
      if (!bearer && typeof parsed.token === "string" && parsed.token.trim()) bearer = parsed.token.trim();
      if (typeof parsed.sessionToken === "string" && parsed.sessionToken.trim()) sessionToken = parsed.sessionToken.trim();
      if (typeof parsed.expires === "string") sessionExpires = Date.parse(parsed.expires) || 0;
    }
  }
  if (!bearer) bearer = pastedBearer(raw);
  // A real usage reading names its account by email; apply it only there.
  const reading = feed && (feed.rate_limit || feed.plan_type) ? feed : null;
  const key = String((reading && reading.email) || "").trim().toLowerCase();
  let targets = key ? [...accounts.values()].filter((a) => String(a.email || "").toLowerCase() === key) : [];
  // Otherwise the text is saved for the account chosen on the page.
  if (!targets.length) {
    const want = String(id || "").trim().toLowerCase();
    targets = accounts.has(id) ? [accounts.get(id)] : (want ? [...accounts.values()].filter((a) => String(a.email || "").toLowerCase() === want) : []);
  }
  if (!targets.length) {
    return { ok: false, error: "not_found", message: reading
      ? `Usage arrived for ${maskEmail(key) || "an account"}, but no account with that email is known. Add it with Add account first.`
      : "Choose the account the cookie belongs to." };
  }
  const cookie = sanitizeBrowserCookie(pasted);
  const tokenOK = /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(bearer) ? bearer : "";
  if (!cookie && !feed && !tokenOK) return { ok: false, error: "bad_cookie", message: "Paste the cookie header of a chatgpt.com request: name=value pairs separated by semicolons." };
  const fed = reading ? targets.filter((acc) => String(acc.email || "").toLowerCase() === key && applyBrowserUsage(acc, reading)) : [];
  for (const acc of targets) {
    const entry = { ...(browserCookies[acc.id] || {}), savedAt: Date.now() };
    if (cookie) entry.cookie = cookie;
    if (tokenOK) entry.token = tokenOK;
    if (sessionToken) { entry.sessionToken = sessionToken; entry.sessionExpires = sessionExpires; }
    if (cookie || tokenOK || sessionToken) browserCookies[acc.id] = entry;
    acc.usageWarned = false;
  }
  scheduleStateSave();
  // Usage the tab already sent is fresher than any poll; only poll without it.
  if (!fed.length) for (const acc of targets) await refreshWhamQuota(acc, { force: true });
  const acc = targets.find(isTokenSharingAccount) || targets[0];
  const quota = accountSummary(acc).quota;
  return {
    ok: true, account: acc.id, quota,
    message: reading && !fed.length
      ? "Saved for this account. The usage in the text comes from another login, so it was not applied."
      : quota ? "Usage read with the browser. The dashboard updates within a minute."
      : "Saved, but usage is not readable yet. Copy a request as fetch from a chatgpt.com tab signed in as this account and paste it here.",
  };
}

// Usage fetched inside the signed-in chatgpt.com tab is as good as a poll.
function applyBrowserUsage(acc, feed) {
  if (!isPlainObject(feed) || (!feed.rate_limit && !feed.plan_type)) return false;
  if (isTokenSharingAccount(acc)) acc.usageConfirmed = true;
  acc.usageFailures = 0;
  acc.usageRetryAt = 0;
  acc.usageFedAt = Date.now();
  captureQuotaWindows(acc, feed.rate_limit, feed.plan_type);
  return true;
}

// Runs in a signed-in chatgpt.com tab. ChatGPT keeps its sign-in cookie hidden
// from page scripts, and its Content Security Policy can block requests to the
// proxy, so the script reads the usage there, shows it in a small panel, keeps
// it current once a minute and copies it, with the cookies a page can read,
// for the cookie page. `hint` is the account id the plugin already knows.
// Runs in a signed-in chatgpt.com tab. ChatGPT keeps its session cookie hidden
// from page scripts, and its Content Security Policy can block requests to the
// proxy, so the script reads the tab's session, uses its Codex token to read
// the usage, shows both in a small panel and copies them, and also opens the
// cookie page with them, for the plugin.
function browserFeedScript(origin = "") {
  return `(() => {
  const plugin = ${JSON.stringify(String(origin || "http://127.0.0.1:17340"))};
  // The page session holds the Codex token, the session cookie's value and its expiry.
  let found = { status: null, token: "", sessionToken: "", expires: "", account: "" };
  const request = async (path, headers) => {
    const res = await fetch(path, { credentials: "include", headers: { accept: "application/json", "oai-language": "en-US", ...headers } });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  };
  const load = async () => {
    if (found.sessionToken || found.token) return;
    try {
      const r = await request("/api/auth/session", {});
      found.status = r.status;
      if (r.ok) {
        const j = JSON.parse(r.text);
        found.token = j.accessToken || "";
        found.sessionToken = j.sessionToken || "";
        found.expires = j.expires || "";
        found.account = (j.account && j.account.id) || "";
      }
    } catch (e) { found.status = "error: " + String((e && e.message) || e); }
  };
  const read = async () => {
    await load();
    const headers = { ...(found.account ? { "chatgpt-account-id": found.account } : {}), ...(found.token ? { Authorization: "Bearer " + found.token } : {}) };
    try {
      const r = await request("/backend-api/wham/usage", headers);
      if (r.ok) return JSON.parse(r.text);
      return { http: r.status, session: found.status, token: found.token ? "from the page session" : "none" };
    } catch (e) { return { error: String((e && e.message) || e), session: found.status }; }
  };
  document.getElementById("codex-proxy-box")?.remove();
  clearInterval(window.__codexProxyFeed);
  const box = document.createElement("div");
  box.id = "codex-proxy-box";
  Object.assign(box.style, { position: "fixed", right: "16px", bottom: "16px", zIndex: 2147483647, padding: "12px", background: "#fff", color: "#111", border: "1px solid #999", borderRadius: "8px", fontFamily: "system-ui,sans-serif", fontSize: "13px", boxShadow: "0 2px 12px #0004" });
  const note = document.createElement("div");
  Object.assign(note.style, { margin: "6px 0", maxWidth: "380px" });
  const text = document.createElement("textarea");
  text.readOnly = true;
  Object.assign(text.style, { width: "360px", height: "80px", font: "11px monospace" });
  const copy = document.createElement("button");
  copy.textContent = "Send usage to codex-proxy";
  const stop = document.createElement("button");
  stop.textContent = " ×";
  stop.title = "Stop";
  Object.assign(stop.style, { float: "right", cursor: "pointer" });
  box.append(stop, copy, note, text);
  document.body.append(box);
  let auto = false, own = false;
  const refresh = async () => {
    const usage = await read();
    text.value = JSON.stringify({ codexProxy: true, token: found.token, sessionToken: found.sessionToken, expires: found.expires, usage });
    const w = (usage && usage.rate_limit) || {};
    note.textContent = usage && usage.plan_type
      ? usage.email + " · " + usage.plan_type + " · 5-hour " + (w.primary_window ? w.primary_window.used_percent : "?") + "% · weekly " + (w.secondary_window ? w.secondary_window.used_percent : "?") + "% · session valid until " + (found.expires || "?")
      : "Usage not read: " + JSON.stringify(usage).slice(0, 200);
  };
  // The page may only talk to the plugin by opening its page, which then saves what it received.
  const send = () => {
    const url = plugin + "/cookie?paste=" + encodeURIComponent(text.value);
    const page = window.open(url, "_blank");
    if (!page) window.location.href = url;
  };
  const copyNow = () => {
    text.focus();
    text.select();
    let ok = false;
    own = true;
    try { ok = document.execCommand("copy"); } catch (e) {}
    own = false;
    navigator.clipboard.writeText(text.value).then(() => { ok = true; }, () => {});
    return ok;
  };
  copy.onclick = () => { send(); auto = copyNow(); refresh(); };
  document.addEventListener("copy", () => { if (!own) auto = false; }, true);
  document.addEventListener("cut", () => { auto = false; }, true);
  stop.onclick = () => { clearInterval(window.__codexProxyFeed); box.remove(); };
  window.__codexProxyFeed = setInterval(async () => { await refresh(); if (auto) copyNow(); }, 60000);
  refresh();
  console.log("codex-proxy: use the button at the bottom right to send this account's usage to the plugin.");
})();`;
}
function cookiePageUrl(accountID = "") {
  const port = Number(process.env.CODEX_PROXY_PORT) || PORT_DEFAULT;
  return `http://127.0.0.1:${port}/cookie${accountID ? `?account=${encodeURIComponent(accountID)}` : ""}`;
}

function openCookiePage(accountID = "") {
  const url = cookiePageUrl(String(accountID || ""));
  openExternalUrl(url);
  return { ok: true, url, message: "Cookie page opened in your browser. Paste the cookie of a chatgpt.com tab signed in as this account." };
}

// The local page the Cookie button opens: pick an account, paste, read usage.
function cookiePageHtml(accountID) {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const script = browserFeedScript(new URL(cookiePageUrl()).origin);
  const options = visibleAccounts().map((a) => `<option value="${esc(a.id)}"${a.id === accountID ? " selected" : ""}>${esc(a.label)} — ${esc(a.plan || "plan unknown")}${a.confirmed === false ? " (unconfirmed)" : ""}${a.browserCookie ? " (cookie saved)" : ""}</option>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>codex-proxy: browser cookie</title>
<style>body{font-family:system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 20px;line-height:1.5}textarea{width:100%;box-sizing:border-box;height:110px;font:12px monospace}button{padding:6px 14px}#out{white-space:pre-wrap}</style></head>
<body><h2>Read usage with a browser cookie</h2>
<p>For an account whose sign-in chatgpt.com rejects. In a chatgpt.com tab signed in as that account, open the developer tools, pick any request to <code>chatgpt.com/backend-api</code> and copy the value of its <code>cookie</code> request header. The cookie stays in this plugin's state file on your computer.</p>
<p><label>Account<br><select id="account" style="width:100%">${options}</select></label></p>
<p><label>Cookie header, or the text the ChatGPT script copied<br><textarea id="cookie" placeholder="oai-did=…; __Secure-next-auth.session-token.0=…; …  — or the copied text starting with {"></textarea></label></p>
<p><button id="save" onclick="save()">Save and read usage</button></p>
<p id="out"></p>
<h3>Or let the ChatGPT tab do it</h3>
<p>ChatGPT keeps its sign-in cookie hidden from page scripts and may block page requests to this plugin. The script below reads the usage inside the signed-in tab, shows it in a small panel and keeps it current once a minute. Its button copies the usage, with the cookies it can read, for the box above.</p>
<ol><li>Open a chatgpt.com tab signed in as the account. On the account's Codex page (chatgpt.com/codex) the panel can also pick up the token the page itself uses.</li><li>Press <b>F12</b>, choose <b>Console</b>, paste the script below and press <b>Enter</b>. If the browser warns about pasting, type <code>allow pasting</code> first.</li><li>Click <b>Copy usage for codex-proxy</b> on the ChatGPT page, then paste into the box above. The account is saved as soon as you paste.</li></ol>
<p><textarea id="script" readonly style="height:190px">${esc(script)}</textarea></p>
<p><button id="copy" onclick="copyScript()">Copy script</button> <span id="copied"></span></p>
<script>
async function copyScript() {
  const text = document.getElementById("script").value;
  const note = document.getElementById("copied");
  try { await navigator.clipboard.writeText(text); note.textContent = "Copied. Paste it into the chatgpt.com console."; }
  catch (e) { const box = document.getElementById("script"); box.select(); document.execCommand("copy"); note.textContent = "Copied. Paste it into the chatgpt.com console."; }
}
</script>
<script>
async function save() {
  const out = document.getElementById("out");
  const button = document.getElementById("save");
  button.disabled = true; out.textContent = "Reading usage…";
  // The page script copies cookie and usage as one JSON text.
  let cookie = document.getElementById("cookie").value, usage;
  // Text the page script sends also carries the session; the plugin reads it from the whole text.
  try { const parsed = JSON.parse(cookie); if (parsed && typeof parsed === "object") usage = parsed.usage; } catch (e) {}
  try {
    const res = await fetch("/cookie", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ account: document.getElementById("account").value, cookie, usage }) });
    const j = await res.json().catch(() => ({}));
    out.textContent = j.message || ("HTTP " + res.status);
  } catch (e) { out.textContent = String(e && e.message || e); }
  button.disabled = false;
}
document.getElementById("cookie").addEventListener("input", () => {
  clearTimeout(window.__codexProxySave);
  window.__codexProxySave = setTimeout(() => { if (document.getElementById("cookie").value.trim().startsWith("{")) save(); }, 500);
});
// The ChatGPT page script hands its text over in the address when it cannot reach the plugin.
const paste = new URLSearchParams(location.search).get("paste");
if (paste) { document.getElementById("cookie").value = paste; history.replaceState(null, "", location.pathname); save(); }
</script></body></html>`;
}

// Same lookup as OpenCode's OpenAI integration: the account id is a claim of the
// access token (unverified decode; the token is only ever sent back to OpenAI).
function chatgptAccountIdFromToken(token) {
  const claims = decodeJwtClaims(token);
  if (!isPlainObject(claims)) return "";
  const auth = claims["https://api.openai.com/auth"];
  return claims.chatgpt_account_id || (isPlainObject(auth) && auth.chatgpt_account_id)
    || (Array.isArray(claims.organizations) && isPlainObject(claims.organizations[0]) && claims.organizations[0].id) || "";
}

// A token-sharing account is confirmed once its own sign-in has read plan usage.
function accountConfirmed(acc) {
  return !isTokenSharingAccount(acc) || acc.usageConfirmed === true || hasLegacyCredentialFor(acc.email);
}

// Emulated Codex OAuth: the exact Codex CLI flow (client app_EMoamEEZ73f0CkXaXp7hrann,
// scopes openid profile email offline_access api.connectors.read api.connectors.invoke,
// PKCE S256, local callback on 127.0.0.1:1455/1457, originator codex_cli_rs) run by
// the plugin itself — Codex does NOT need to be installed. The resulting credential
// is a full Codex login: it can read wham/usage plan quota and call the Codex backend.
const CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CODEX_OAUTH_AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";
const CODEX_OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token";
const CODEX_OAUTH_SCOPES = "openid profile email offline_access api.connectors.read api.connectors.invoke";
// The two ChatGPT sign-ins the plugin can open in the browser. "chatgpt" is the
// plain ChatGPT sign-in (the ChatGPT web app's client, as OpenCode's token
// sharing uses it), "codex" the Codex CLI client with its extra permissions.
const CHATGPT_OAUTH_CLIENT_ID = "app_X8zY6vs'pN9tR2dE7nK1jM5gH";
const OAUTH_CLIENTS = {
  chatgpt: { key: "chatgpt", label: "ChatGPT", id: CHATGPT_OAUTH_CLIENT_ID, tokenURL: OPENCODE_TOKEN_URL, scope: "openid profile email offline_access", host: "localhost" },
  codex: { key: "codex", label: "Codex", id: CODEX_OAUTH_CLIENT_ID, tokenURL: CODEX_OAUTH_TOKEN_URL, scope: CODEX_OAUTH_SCOPES, host: "127.0.0.1" },
};
const codexOAuthPending = (globalThis.__codexProxyCodexOAuth ||= { server: null, timer: null });

async function startCodexOAuthFlow(purpose = "account", { loginHint = "", client = "chatgpt" } = {}) {
  const oauth = OAUTH_CLIENTS[client] || OAUTH_CLIENTS.chatgpt;
  // Replace any previous pending callback listener.
  try { codexOAuthPending.server?.close?.(); } catch {}
  if (codexOAuthPending.timer) { clearTimeout(codexOAuthPending.timer); codexOAuthPending.timer = null; }
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = crypto.randomBytes(24).toString("base64url");
  const listen = (port) => new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(port, "127.0.0.1", () => resolve(s));
  });
  let server = null;
  let port = 0;
  for (const p of [1455, 1457]) {
    try { server = await listen(p); port = p; break; } catch {}
  }
  if (!server) throw new Error("ChatGPT sign-in callback ports 1455 and 1457 are both in use");
  codexOAuthPending.server = server;
  let redirectUri = `http://${oauth.host}:${port}/auth/callback`;
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  let settled = false;
  const finish = (result) => {
    if (settled) return;
    settled = true;
    if (codexOAuthPending.timer) { clearTimeout(codexOAuthPending.timer); codexOAuthPending.timer = null; }
    try { server.close(); } catch {}
    if (codexOAuthPending.server === server) codexOAuthPending.server = null;
    if (result.ok) {
      ensureAccountsFresh({ force: true });
      refreshAllQuotas().catch(() => {});
    }
    resolveDone(result);
  };
  server.on("request", async (req, res) => {
    let u;
    try { u = new URL(req.url || "/", redirectUri); } catch { res.writeHead(400).end("Bad request"); return; }
    if (u.pathname !== "/auth/callback") { res.writeHead(404).end("Not found"); return; }
    const err = u.searchParams.get("error_description") || u.searchParams.get("error");
    const code = u.searchParams.get("code");
    if (err || !code || u.searchParams.get("state") !== state) {
      const msg = err || (code ? "Invalid OAuth state" : "Missing authorization code");
      res.writeHead(400, { "Content-Type": "text/html" }).end(`<!doctype html><html><body style="font-family:sans-serif;padding:24px"><h2>Sign-in failed</h2><p>${msg}</p></body></html>`);
      finish({ ok: false, error: msg });
      return;
    }
    try {
      const tokenRes = await fetch(oauth.tokenURL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: oauth.id,
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }).toString(),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await tokenRes.text().catch(() => "");
      let j = null;
      try { j = JSON.parse(text); } catch {}
      if (!tokenRes.ok || !j?.access_token || !j?.refresh_token) throw new Error(`token exchange failed (${tokenRes.status}): ${text.slice(0, 200)}`);
      const idClaims = decodeJwtClaims(j.id_token) || {};
      const atClaims = decodeJwtClaims(j.access_token) || {};
      const authInfo = idClaims["https://api.openai.com/auth"] || atClaims["https://api.openai.com/auth"] || {};
      const accountId = authInfo.chatgpt_account_id || "";
      const email = idClaims.email || atClaims.email || "";
      const plan = authInfo.chatgpt_plan_type || "free";
      const expMs = Number(atClaims.exp) ? Number(atClaims.exp) * 1000 : Date.now() + (Number(j.expires_in) || 3600) * 1000;
      fs.mkdirSync(IDENTITIES_DIR, { recursive: true });
      const target = path.join(IDENTITIES_DIR, `${oauth.key}-oauth-${sha1hex(accountId || email || String(Date.now())).slice(0, 10)}.json`);
      const raw = {
        type: "codex",
        email,
        id_token: j.id_token,
        access_token: j.access_token,
        refresh_token: j.refresh_token,
        account_id: accountId,
        client_id: oauth.id,
        token_url: oauth.tokenURL,
        last_refresh: new Date().toISOString(),
        expired: new Date(expMs).toISOString(),
        plan_type: plan,
        label: email,
        oauth_emulated: oauth.key,
      };
      atomicWriteFile(target, JSON.stringify(raw, null, 2) + "\n");
      log(`emulated ${oauth.label} OAuth complete: ${email || accountId} (${plan}) -> ${path.basename(target)}`);
      res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html><html><body style="font-family:sans-serif;padding:24px"><h2>Signed in</h2><p>${email || "ChatGPT account"} added to codex-proxy. You can close this tab.</p></body></html>`);
      finish({ ok: true, file: target, email, accountId, plan });
    } catch (e) {
      const msg = String(e?.message || e);
      log(`emulated ${oauth.label} OAuth token exchange failed: ${msg}`);
      res.writeHead(500, { "Content-Type": "text/html" }).end(`<!doctype html><html><body style="font-family:sans-serif;padding:24px"><h2>Sign-in failed</h2><p>${msg}</p></body></html>`);
      finish({ ok: false, error: msg });
    }
  });
  codexOAuthPending.timer = setTimeout(() => finish({ ok: false, error: `${oauth.label} sign-in timed out` }), 5 * 60 * 1000);
  codexOAuthPending.timer.unref?.();
  const authUrlFor = (callback) => `${CODEX_OAUTH_AUTHORIZE_URL}?${new URLSearchParams({
    response_type: "code",
    client_id: oauth.id,
    redirect_uri: callback,
    scope: oauth.scope,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...(oauth.key === "codex" ? { id_token_add_organizations: "true", codex_cli_simplified_flow: "true", originator: "codex_cli_rs" } : {}),
    state,
    prompt: "select_account",
    ...(loginHint ? { login_hint: loginHint } : {}),
  }).toString()}`;
  // The ChatGPT client registers the callback addresses it accepts, and that
  // list can differ from the Codex client's: ask ChatGPT before opening the
  // browser, so a rejected address never ends on an error page.
  if (oauth.key === "chatgpt") {
    const accepted = [];
    for (const host of ["localhost", "127.0.0.1"]) {
      const callback = `http://${host}:${port}/auth/callback`;
      if (!await rejectsAuthorizeUrl(authUrlFor(callback))) accepted.push(callback);
    }
    if (!accepted.length) {
      log("ChatGPT accepts no callback address for its sign-in client; starting the Codex sign-in instead");
      return startCodexOAuthFlow("chatgpt-login-fallback", { loginHint, client: "codex" });
    }
    redirectUri = accepted[0];
  }
  const authUrl = authUrlFor(redirectUri);
  openExternalUrl(authUrl);
  log(`started emulated ${oauth.label} OAuth (${purpose}) on ${oauth.host}:${port}`);
  // A ChatGPT sign-in that ChatGPT rejects outright falls back to the Codex
  // client; a cancelled or unfinished one waits for the user instead.
  const result = done.then((r) => {
    if (r.ok || oauth.key !== "chatgpt" || /timed out|access_denied|Invalid OAuth state|Missing authorization code/i.test(r.error || "")) return r;
    log(`ChatGPT sign-in failed (${r.error}); starting the Codex sign-in instead`);
    return startCodexOAuthFlow("chatgpt-login-fallback", { loginHint, client: "codex" }).then(() => ({ ok: true, started: true, fallback: "codex", error: r.error }));
  });
  result.then((r) => { if (!r.ok) log(`emulated ${oauth.label} OAuth ended: ${r.error}`); });
  return {
    ok: true, started: true, via: `${oauth.key}-oauth`, url: authUrl, port,
    message: `${oauth.label} sign-in opened in your browser — the account and its 5h/Weekly usage appear automatically.`,
  };
}

function hasLegacyCredentialFor(email) {
  const emailKey = String(email || "").toLowerCase();
  if (!emailKey) return false;
  return [...accounts.values()].some((a) => String(a.email || "").toLowerCase() === emailKey && !isTokenSharingAccount(a));
}

// Manual sign-in for one unconfirmed account, started only by the ChatGPT login
// button: the ChatGPT sign-in by default, the Codex client when asked, so the
// account's real 5h/Weekly quota can be read. It is never started automatically.
async function codexLoginFor(id = "", { client = "chatgpt" } = {}) {
  ensureAccountsFresh();
  await syncOpenCodeIdentities({ force: true });
  let loginHint = "";
  if (id) {
    const target = visibleAccounts().find((a) => a.id === id || a.label === id || a.email === id) || accounts.get(id);
    if (!target) return { ok: false, error: "not_found", message: `Account ${id} not found` };
    loginHint = target.email || "";
  }
  try {
    return await startCodexOAuthFlow(client === "codex" ? "codex-login" : "chatgpt-login", { loginHint, client });
  } catch (e) {
    return { ok: false, error: "oauth_error", message: String(e?.message || e) };
  }
}

async function refreshAllQuotas() {
  await Promise.allSettled([...accounts.values()].filter((a) => !a.needsLogin).map((a) => refreshWhamQuota(a)));
  await maybeRotateActiveFromQuota("quota");
}

function quotaWindowExhausted(pct, resetAt, now = Date.now()) {
  const p = Number(pct);
  // ChatGPT reports 99% when the subscription-sharing/5h limit is already hit
  // (used_percent rounds down), so treat >=99% as exhausted.
  if (!Number.isFinite(p) || p < 99) return false;
  const r = Number(resetAt) || 0;
  return !r || r > now; // a reached window whose reset time has passed is fresh again
}

// Derive cooldown from the same quota snapshot used for routing, including
// after reload. null = available, 0 = reached without a known reset time.
function quotaReachedResetAt(acc, now = Date.now()) {
  const q = acc?.quota;
  if (!q) return null;
  // A partial reading or an older saved limit may have no reset. Anchor the
  // fallback to its observation time so dashboard polls cannot extend it.
  const primaryReset = windowReset(q, "primary");
  const weeklyReset = windowReset(q, "secondary");
  const primary = quotaWindowExhausted(q.primaryUsedPercent, primaryReset, now);
  const weekly = quotaWindowExhausted(q.secondaryUsedPercent, weeklyReset, now);
  if (!primary && !weekly) return null;
  // Both windows must have capacity before the account can be used again.
  return Math.max(primary ? primaryReset : 0, weekly ? weeklyReset : 0);
}

function quotaExhausted(acc, now = Date.now()) {
  return quotaReachedResetAt(acc, now) !== null;
}

// On hot upgrade, an earlier poller may have replaced a plan limit with
// zeros while the account still has the original cooldown in memory.
function restorePlanCooldown(acc, now) {
  const until = acc.cooldownUntil;
  const reason = acc.cooldownReason || "";
  if (!(until > now) || quotaExhausted(acc, now)) return;
  if (reason !== "manual_exhaust" && reason !== "provider.chatgpt-limit" && !isQuotaLimitError({ code: reason })) return;
  markQuotaReached(acc, reason, { cooldownUntil: until, restoring: true });
}

// A usage-limit error means the account really is out for the current window,
// even if wham/usage still reports 99% (subscription sharing often fires at 99%).
// Mark that window 100% and keep the account out of rotation until it resets.
function markQuotaReached(acc, reason = "usage_limit_reached", result = {}) {
  if (!acc) return;
  const now = Date.now();
  applySavedQuota(acc);
  const q = acc.quota || (acc.quota = {});
  const hint = result.cooldownUntil > now ? result.cooldownUntil : 0;
  const weekly = /week/i.test(`${reason} ${result.message || ""}`) ||
    quotaWindowExhausted(q.secondaryUsedPercent, windowReset(q, "secondary"), now) ||
    (hint && Math.abs(hint - q.secondaryResetAt) < 2000) || hint > now + 5 * 3600_000 + 60_000;
  const slot = weekly ? "secondary" : "primary";
  const cachedReset = result.restoring ? 0 : Number(q[`${slot}ResetAt`]) || 0;
  const resetAt = Math.max(hint, cachedReset > now ? cachedReset : 0) || now + 5 * 60_000;
  q[`${slot}UsedPercent`] = 100;
  // Persist the reset with the percentage so a reload cannot lock out an
  // account indefinitely when no quota snapshot was available before the 429.
  q[`${slot}ResetAt`] = resetAt;
  q[`${slot}ObservedAt`] = now;
  saveQuota(acc, now);
  acc.cooldownUntil = Math.max(Number(acc.cooldownUntil) || 0, resetAt);
  acc.cooldownReason = reason;
}

// Manual activation, rotation, and requests share the same eligibility check.
function selectableAccount(acc, now = Date.now()) {
  return !!acc && !acc.needsLogin && !(acc.cooldownUntil > now) && !quotaExhausted(acc, now);
}

function quotaScore(acc) {
  const q = acc.quota || {};
  return (Number(q.primaryUsedPercent) || 0) + (Number(q.secondaryUsedPercent) || 0) / 4;
}

// One ChatGPT account can be present through several credentials at once: the
// live ~/.codex/auth.json login, a cached copy, and OpenCode's own ChatGPT OAuth
// credential(s) for the same email. They share the same account/quota, so the
// pool is deduplicated by email for selection and display. Priority:
// OpenCode token-sharing > OpenCode legacy OAuth > live Codex login > file/cache.
function canonicalAccountKey(acc) {
  const email = String(acc?.email || "").trim().toLowerCase();
  return email ? `email:${email}` : `id:${acc?.id || ""}`;
}

function accountRank(acc) {
  if (acc.format === "opencode") return acc.opencodeMethod === "chatgpt-token-sharing" ? 4 : 3;
  try { if (path.resolve(acc.file) === PRIMARY_AUTH_FILE) return 2; } catch {}
  return 1;
}

function visibleAccounts() {
  const best = new Map();
  for (const acc of accounts.values()) {
    const key = canonicalAccountKey(acc);
    const prev = best.get(key);
    if (!prev) { best.set(key, acc); continue; }
    const score = (a) => accountRank(a) * 1e16 + (Number(a.expiresAt) || 0);
    if (score(acc) > score(prev)) best.set(key, acc);
  }
  let primaryEmail = "";
  for (const a of accounts.values()) {
    if (a.format === "opencode") continue;
    try {
      if (path.resolve(a.file) === PRIMARY_AUTH_FILE) { primaryEmail = String(a.email || "").trim().toLowerCase(); break; }
    } catch {}
  }
  const winners = [...best.values()];
  // Credentials for the same account share quota; keep the freshest snapshot visible.
  for (const w of winners) {
    const key = canonicalAccountKey(w);
    for (const a of accounts.values()) {
      if (a === w || canonicalAccountKey(a) !== key || !a.quota) continue;
      if (!w.quota || (a.quota.updatedAt || 0) > (w.quota.updatedAt || 0)) w.quota = a.quota;
    }
  }
  const order = (x) => {
    const email = String(x.email || "").trim().toLowerCase();
    if (email && email === primaryEmail) return 0;
    if (x.format === "opencode") return 1;
    return 2;
  };
  winners.sort((a, b) => order(a) - order(b) || a.id.localeCompare(b.id));
  return winners;
}

function visibleAccountFor(id) {
  const acc = accounts.get(id);
  if (!acc) return undefined;
  const vis = visibleAccounts();
  if (vis.some((a) => a.id === acc.id)) return acc;
  const key = canonicalAccountKey(acc);
  return vis.find((a) => canonicalAccountKey(a) === key);
}

function selectAccount(sessionID, tried) {
  const now = Date.now();
  const pin = pins.get(sessionID);
  const pinned = pin ? visibleAccountFor(pin.account) : undefined;
  if (pinned && selectableAccount(pinned, now) && !tried.has(pinned.id)) {
    if (pin.account !== pinned.id) setPin(sessionID, pinned.id);
    return pinned;
  }
  // "Set active account": the chosen identity leads for new sessions (existing
  // sessions are repinned when it is set). Falls back to normal selection when
  // it is cooling down, needs login, reached quota, or failed this request.
  if (activeAccount.id && !tried.has(activeAccount.id)) {
    const preferred = visibleAccountFor(activeAccount.id);
    if (preferred && selectableAccount(preferred, now)) {
      if (preferred.id !== activeAccount.id) activeAccount.id = preferred.id;
      setPin(sessionID, preferred.id);
      return preferred;
    }
  }
  const list = visibleAccounts().filter((a) => selectableAccount(a, now) && !tried.has(a.id));
  if (!list.length) return null;
  list.sort((a, b) =>
    liveSessionCount(a.id, now) - liveSessionCount(b.id, now) ||
    quotaScore(a) - quotaScore(b) ||
    (a.lastUsedAt || 0) - (b.lastUsedAt || 0) ||
    a.id.localeCompare(b.id));
  const chosen = list[0];
  if (!pinned || !selectableAccount(pinned, now) || tried.has(pinned.id)) {
    setPin(sessionID, chosen.id);
  }
  return chosen;
}

function hasRetryableAccount(excluded) {
  const now = Date.now();
  return visibleAccounts().some((a) => !excluded.has(a.id) && selectableAccount(a, now));
}

// Local tokens used through codex-proxy or native OpenAI in the last 5h / 7d. Used
// for "unconfirmed" OpenCode token-sharing accounts (no Codex login yet), whose
// access tokens cannot read ChatGPT's wham/usage plan-quota endpoint.
function localUsageFor(acc) {
  loadUsage();
  const now = Date.now();
  const email = String(acc?.email || "").trim().toLowerCase();
  const id = acc?.id;
  let tokens5h = 0, requests5h = 0, tokens7d = 0, requests7d = 0;
  for (const r of usageRecords()) {
    const match = r.account === id || (email && String(usageAccountLabel(r) || "").trim().toLowerCase() === email);
    if (!match) continue;
    const age = now - r.t;
    if (age > 7 * 24 * 3600 * 1000) continue;
    const toks = (Number(r.input) || 0) + (Number(r.output) || 0);
    tokens7d += toks;
    requests7d += 1;
    if (age <= 5 * 3600 * 1000) { tokens5h += toks; requests5h += 1; }
  }
  return { tokens5h, requests5h, tokens7d, requests7d };
}

function accountSummary(acc) {
  const isOpenCode = acc.format === "opencode";
  // "Confirmed" = we have a credential that can read real plan quota (a legacy
  // Codex login for the same email, the account itself is a Codex login, or its
  // own ChatGPT sign-in has read usage). Unconfirmed accounts use local usage.
  const confirmed = accountConfirmed(acc);
  const q = confirmed && acc.quota ? acc.quota : {};
  const primary = !isOpenCode && path.resolve(acc.file) === PRIMARY_AUTH_FILE;
  const cached = !isOpenCode && isManagedIdentityFile(acc.file);
  const vis = visibleAccounts();
  const effectiveActiveId = activeAccount.id && vis.some((a) => a.id === activeAccount.id)
    ? activeAccount.id
    : (vis[0] ? vis[0].id : null);
  const now = Date.now();
  const quotaReset = quotaReachedResetAt(acc, now);
  const explicitCooldown = acc.cooldownUntil > now ? acc.cooldownUntil : 0;
  const cooldownUntil = Math.max(explicitCooldown, quotaReset || 0);
  return {
    id: acc.id,
    label: maskEmail(acc.label || acc.email || acc.id),
    email: acc.email || "",
    fullLabel: String(acc.label || acc.email || acc.id || ""),
    plan: acc.planType || q.planType || null,
    source: isOpenCode ? "opencode oauth" : path.basename(acc.file),
    sourceKind: isOpenCode ? "opencode-oauth" : primary ? "codex-login" : cached ? "cached-identity" : "file",
    primary,
    cached,
    active: acc.id === effectiveActiveId && selectableAccount(acc, now),
    opencode: isOpenCode,
    opencodeMethod: isOpenCode ? (acc.opencodeMethod || null) : null,
    format: acc.format,
    confirmed,
    needsLogin: !!acc.needsLogin,
    needsLoginReason: acc.needsLogin ? acc.needsLoginReason : null,
    expiresAt: acc.expiresAt,
    expiresInSec: Math.max(0, Math.round((acc.expiresAt - Date.now()) / 1000)),
    cooldownUntil,
    cooldownReason: (explicitCooldown && acc.cooldownReason) || (quotaReset !== null ? "quota_reached" : null),
    cooling: quotaReset !== null || cooldownUntil > now,
    quota: confirmed && acc.quota ? {
      primaryUsedPercent: q.primaryUsedPercent ?? null,
      primaryResetAt: q.primaryResetAt ?? null,
      primaryWindowMinutes: q.primaryWindowMinutes ?? null,
      secondaryUsedPercent: q.secondaryUsedPercent ?? null,
      secondaryResetAt: q.secondaryResetAt ?? null,
      secondaryWindowMinutes: q.secondaryWindowMinutes ?? null,
      activeLimit: q.activeLimit ?? null,
      creditsBalance: q.creditsBalance ?? null,
      updatedAt: q.updatedAt ?? null,
    } : null,
    liveSessions: liveSessionCount(acc.id),
    lastUsedAt: acc.lastUsedAt || 0,
    localUsage: localUsageFor(acc),
    browserCookie: !!browserCookies[acc.id],
    // The plan's current offer and when it ends, as the ChatGPT page reports it.
    offer: (() => {
      const o = entitlements[String(acc.email || "").toLowerCase()] || acc.entitlement;
      return o && Number(o.endsAt) > 0 ? { endsAt: Number(o.endsAt), isTrial: o.isTrial === true, planType: o.planType || null, checkedAt: Number(o.checkedAt) || 0 } : null;
    })(),
    // Expiry of the saved session or Codex token in milliseconds.
    browserExpiresAt: (Number(browserCookies[acc.id]?.sessionExpires) || (Number(decodeJwtClaims(browserCookies[acc.id]?.token || "")?.exp) || 0) * 1000) || null,
  };
}

// ---------------------------------------------------------------------------
// Model catalog (Codex client models endpoint, fallback ~/.codex/models_cache.json)
// ---------------------------------------------------------------------------

const catalog = (globalThis.__codexProxyCatalog ||= { models: null, fetchedAt: 0, source: null });

function catalogFromCacheFile() {
  for (const file of [path.join(CODEX_HOME, "models_cache.json"), MODELS_CACHE_FILE]) {
    const j = safeParseJson((() => { try { return fs.readFileSync(file, "utf8"); } catch { return null; } })());
    if (isPlainObject(j) && Array.isArray(j.models) && j.models.length) return j.models;
  }
  return null;
}

function normalizeCatalogModels(list) {
  const out = [];
  const seen = new Set();
  for (const m of list || []) {
    if (!isPlainObject(m) || typeof m.slug !== "string" || !m.slug) continue;
    if (m.supported_in_api === false) continue;
    if (seen.has(m.slug)) continue;
    seen.add(m.slug);
    out.push(m);
  }
  return out;
}

async function fetchCatalogFromUpstream(acc, token) {
  if (!acc || !token) return null;
  const tokenSharing = acc.format === "opencode" && acc.opencodeMethod === "chatgpt-token-sharing";
  const url = tokenSharing ? `${OPENCODE_UPSTREAM}/models` : `${UPSTREAM_BASE}/models?client_version=${encodeURIComponent(CLIENT_VERSION)}`;
  const headers = tokenSharing
    ? { Accept: "application/json", Authorization: `Bearer ${token}`, "User-Agent": USER_AGENT_DEFAULT }
    : {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        Originator: ORIGINATOR,
        "User-Agent": USER_AGENT_DEFAULT,
        Version: CLIENT_VERSION,
      };
  if (!tokenSharing && acc.accountId) headers["ChatGPT-Account-ID"] = acc.accountId;
  let res;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    log(`catalog fetch network error: ${e?.message || e}`);
    return null;
  }
  if (!res.ok) {
    log(`catalog fetch HTTP ${res.status}`);
    return null;
  }
  const j = await res.json().catch(() => null);
  if (!isPlainObject(j)) return null;
  if (Array.isArray(j.models)) return normalizeCatalogModels(j.models);
  if (Array.isArray(j.data)) return normalizeCatalogModels(j.data.map((m) => ({ ...m, slug: m.slug || m.id })));
  return null;
}

async function refreshCatalog({ force = false } = {}) {
  if (!force && catalog.models && Date.now() - catalog.fetchedAt < 10 * 60 * 1000) return catalog.models;
  await syncOpenCodeIdentities();
  ensureAccountsFresh();
  // Try each usable identity until one returns a catalog (an expired/revoked
  // identity must not hide the catalog from a healthy one).
  const candidates = [...accounts.values()].filter((a) => !a.needsLogin);
  for (const acc of candidates) {
    try {
      let token = await getFreshToken(acc);
      let models = await fetchCatalogFromUpstream(acc, token);
      if (!models && acc.format !== "opencode") {
        token = await getFreshToken(acc, { force: true });
        models = await fetchCatalogFromUpstream(acc, token);
      }
      if (models && models.length) {
        catalog.models = models;
        catalog.fetchedAt = Date.now();
        catalog.source = "upstream";
        try { atomicWriteFile(MODELS_CACHE_FILE, JSON.stringify({ fetchedAt: Date.now(), models }, null, 2) + "\n"); } catch {}
        return catalog.models;
      }
    } catch (e) {
      log(`catalog fetch via ${acc.label} skipped: ${e?.message || e}`);
    }
  }
  if (!catalog.models) {
    let cached = null;
    const disk = safeParseJson((() => { try { return fs.readFileSync(MODELS_CACHE_FILE, "utf8"); } catch { return null; } })());
    if (isPlainObject(disk) && Array.isArray(disk.models) && disk.models.length) cached = disk.models;
    if (!cached) cached = catalogFromCacheFile();
    if (cached) {
      catalog.models = normalizeCatalogModels(cached);
      catalog.source = "cache";
      catalog.fetchedAt = Date.now();
    }
  }
  return catalog.models;
}

function catalogModelsSync() {
  return catalog.models || normalizeCatalogModels(catalogFromCacheFile() || []);
}

// Fast is a service tier on the original model. The numeric catalog priority
// is only a sort order and says nothing about support for this tier.
function supportsFast(model) {
  return (Array.isArray(model?.service_tiers) && model.service_tiers.some(tier => (tier?.id ?? tier) === "priority")) ||
    (Array.isArray(model?.additional_speed_tiers) && model.additional_speed_tiers.includes("fast"));
}

function expireFastMode() {
  if (fastMode.enabled && fastMode.until != null && Date.now() >= fastMode.until) {
    fastMode.enabled = false;
    fastMode.until = null;
    scheduleStateSave();
  }
}

function useFastMode(id, acc) {
  expireFastMode();
  if (!fastMode.enabled || !acc) return false;
  if (fastMode.until != null && !/^(team|business)$/i.test(acc.planType || acc.quota?.planType || "")) return false;
  return supportsFast(catalogModelsSync().find(m => m.slug === id));
}

function setFastMode(enabled, allowExtraUsage) {
  if (typeof enabled !== "boolean") return { ok: false, message: "Expected a boolean Fast mode setting." };
  expireFastMode();
  const promo = Date.now() < FAST_PROMO_END;
  if (enabled && !promo && allowExtraUsage !== true) {
    return { ok: false, message: "The Business promotion ended. Fast now uses more quota." };
  }
  if (enabled && !catalogModelsSync().some(supportsFast)) {
    return { ok: false, message: "No models currently advertise Fast mode." };
  }
  const previous = { ...fastMode };
  fastMode.enabled = enabled;
  fastMode.until = enabled && promo ? FAST_PROMO_END : null;
  stateDirty = true;
  if (!saveStateNow()) {
    Object.assign(fastMode, previous);
    return { ok: false, message: "Could not save Fast mode." };
  }
  return { ok: true, fastMode: enabled };
}

const BALANCED_INSTRUCTION = "Keep reasoning brief for routine tasks. Spend more effort when the task is complex, the evidence conflicts, or a check fails. Verify the result before finishing.";

async function installBalanced(ctx) {
  if (!ctx.session?.hook || !ctx.model?.transform) return;
  const providers = ["openai", PROVIDER_ID];
  const hook = await ctx.session.hook("context", (event) => {
    const { model, system } = event;
    if (model.variant !== "balanced" || !providers.includes(model.providerID)) return;
    if (!system.some(part => part.text === BALANCED_INSTRUCTION)) {
      system.push({ type: "text", text: BALANCED_INSTRUCTION });
    }
  });
  try {
    const transform = await ctx.model.transform(editor => {
      for (const { providerID, id, variants } of editor.list()) {
        if (!providers.includes(providerID) || !variants?.some(v => v.id === "low")) continue;
        const medium = variants.find(v => v.id === "medium" && v.settings?.reasoningEffort === "medium");
        if (!medium) continue;
        // Keep provider-specific Medium settings, including encrypted reasoning.
        const next = variants.filter(v => v.id !== "balanced");
        next.splice(next.indexOf(medium), 0, { ...medium, id: "balanced" });
        editor.update(providerID, id, model => { model.variants = next; });
      }
    });
    return () => Promise.all([hook.dispose(), transform?.dispose()]);
  } catch (error) {
    await hook.dispose();
    throw error;
  }
}

async function installNativeFastMode(ctx) {
  if (!ctx.session?.hook || !ctx.integration?.connection?.active) return;
  // OpenCode lowers the semantic option for both HTTP and WebSocket requests.
  // Scope this to interactive ChatGPT OAuth calls; never opt API keys in.
  return ctx.session.hook("context", async (event) => {
    if (!fastMode.enabled || event.model?.providerID !== "openai" || event.options.serviceTier != null) return;
    const account = await activeOpenAIId(ctx).catch(() => null);
    if (useFastMode(event.model.id, accounts.get(account))) event.options.serviceTier = "priority";
  }, { providerID: "openai" });
}

// OpenCode validates reasoningEffort values against this fixed set. The Codex
// catalog adds higher tiers (ultra, persistent) that OpenCode rejects with
// "invalid_value: Invalid value: 'ultra'. Supported values are: ...". Map those
// tiers to the highest OpenCode-supported effort for the variant settings.
const OPENCODE_REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const CODEX_EFFORT_FALLBACKS = { ultra: "max", persistent: "max" };

function opencodeEffortFor(effort) {
  const v = String(effort || "").trim().toLowerCase();
  if (OPENCODE_REASONING_EFFORTS.includes(v)) return v;
  if (Object.prototype.hasOwnProperty.call(CODEX_EFFORT_FALLBACKS, v)) return CODEX_EFFORT_FALLBACKS[v];
  // Unknown higher-tier Codex efforts are safest at OpenCode's ceiling.
  return "max";
}

// Variant list for an OpenCode model. On models that support Codex's `ultra`
// tier, the plain `max` variant is folded into `ultra` (same wire value "max")
// so the OpenCode UI shows "Ultra" as the top effort instead of "Max".
// `persistent` stays a separate selectable variant id (also mapped to "max").
function opencodeVariantsFor(efforts) {
  const list = (Array.isArray(efforts) ? efforts : []).map((e) => String(e || "").trim().toLowerCase()).filter(Boolean);
  const hasUltra = list.includes("ultra");
  const out = [];
  const seen = new Set();
  for (const effort of list) {
    if (hasUltra && effort === "max") continue;
    if (seen.has(effort)) continue;
    seen.add(effort);
    out.push({ id: effort, settings: { reasoningEffort: opencodeEffortFor(effort) } });
  }
  return out;
}

function opencodeDefaultVariant(defaultEffort, variants) {
  let id = String(defaultEffort || "").trim().toLowerCase();
  if (!id) return null;
  if (!variants.some((v) => v.id === id) && id === "max" && variants.some((v) => v.id === "ultra")) id = "ultra";
  return variants.some((v) => v.id === id) ? id : null;
}

function modelDisplayInfo(m) {
  const efforts = (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [])
    .map((x) => (typeof x === "string" ? x : x?.effort))
    .filter((x) => typeof x === "string" && x);
  const inputs = (Array.isArray(m.input_modalities) ? m.input_modalities : ["text", "image"])
    .map((x) => String(x).toLowerCase())
    .map((x) => (x === "image" ? "image" : x === "audio" ? "audio" : x === "pdf" ? "pdf" : "text"));
  return {
    slug: m.slug,
    name: m.display_name || m.slug,
    description: typeof m.description === "string" ? m.description : undefined,
    context: Number(m.context_window) || 272000,
    output: Math.min(128000, Number(m.context_window) || 272000),
    efforts,
    defaultEffort: typeof m.default_reasoning_level === "string" ? m.default_reasoning_level : (efforts[0] || null),
    input: inputs.length ? [...new Set(inputs)] : ["text"],
    visibility: m.visibility || "list",
    priority: Number(m.priority) || 999,
  };
}

// ---------------------------------------------------------------------------
// Usage accounting
// ---------------------------------------------------------------------------

function loadUsage() {
  if (usage.loaded) return;
  usage.loaded = true;
  const now = Date.now();
  let text = "";
  try { text = fs.readFileSync(USAGE_JSONL, "utf8"); } catch {}
  const records = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const r = safeParseJson(line);
    if (!isPlainObject(r) || !Number.isFinite(r.t)) continue;
    if (now - r.t > USAGE_RETENTION_MS) continue;
    if (typeof r.cost !== "number" || !Number.isFinite(r.cost)) r.cost = estimateCost(r.model, r);
    records.push(r);
  }
  usage.records = records;
  usage.lifetime = {};
  for (const r of records) addToLifetime(usage.lifetime, r);
}

// Native OpenAI requests bypass the proxy. Keep their history in memory, separate
// from the proxy JSONL: OpenCode's "codex" rows already exist in that ledger.
const nativeUsage = (globalThis.__codexProxyNativeUsage ||= {
  records: [], syncedAt: 0, retryAt: 0, pending: null,
});

function usageRecords() {
  return nativeUsage.records.length ? usage.records.concat(nativeUsage.records) : usage.records;
}

function usageAccountLabel(r) {
  return r.accountLabel || accounts.get(r.account)?.email;
}

async function readNativeUsage(file, now) {
  const cutoff = now - USAGE_RETENTION_MS;
  // Re-read the tail to include steps that were in flight on the last poll.
  const since = Math.max(cutoff, nativeUsage.syncedAt - 3600_000);
  const records = new Map();
  for (const r of nativeUsage.records) {
    if (r.t >= cutoff && r.t < since) records.set(r.key, r);
  }
  const db = typeof Bun !== "undefined"
    ? new (await import("bun:sqlite")).Database(file, { readonly: true })
    : new (await import("node:sqlite")).DatabaseSync(file, { readOnly: true });
  try {
    // Project only accounting fields. Never load message content into the plugin.
    const stmt = db.prepare(`
      SELECT id, time_created AS t,
        json_extract(data, '$.native.responseId') AS response_id,
        json_extract(data, '$.credentialID') AS credential,
        json_extract(data, '$.model.id') AS model,
        json_extract(data, '$.tokens') AS tokens,
        json_extract(data, '$.time.firstToken') AS first_token,
        json_extract(data, '$.time.completed') AS completed
      FROM session_message
      WHERE time_created >= ? AND time_created < ? AND type = 'assistant'
        AND json_valid(data) AND json_extract(data, '$.model.providerID') = 'openai'
        AND json_extract(data, '$.tokens') IS NOT NULL
      ORDER BY time_created`);
    // Bound each synchronous indexed read and yield during the initial backfill.
    for (let from = since; from <= now;) {
      const end = Math.min(now + 1, from + 3 * 3600_000);
      for (const row of stmt.all(from, end)) {
        const key = row.response_id || row.id;
        if (!row.model || !row.completed || records.has(key)) continue;
        const tokens = safeParseJson(row.tokens);
        if (!tokens) continue;
        // V2 reports disjoint token counts. Responses includes cache in input
        // and reasoning in output, so restore those totals exactly once.
        const cached = Number(tokens.cache?.read) || 0;
        const cacheWrite = Number(tokens.cache?.write) || 0;
        const reasoning = Number(tokens.reasoning) || 0;
        const input = (Number(tokens.input) || 0) + cached + cacheWrite;
        const output = (Number(tokens.output) || 0) + reasoning;
        if (input + output <= 0) continue;
        const r = {
          key, t: row.t, account: row.credential ? `oc-${row.credential}` : null,
          model: row.model, input, output, cached, cacheWrite, reasoning, total: input + output,
          ms: Math.max(0, row.completed - row.t), ttftMs: Math.max(0, row.first_token - row.t),
        };
        r.cost = estimateCost(r.model, r);
        records.set(key, r);
      }
      from = end;
      if (from <= now) await new Promise((resolve) => setImmediate(resolve));
    }
  } finally {
    db.close();
  }
  nativeUsage.records = [...records.values()];
  nativeUsage.syncedAt = now;
  nativeUsage.retryAt = 0;
}

function refreshNativeUsage() {
  const now = Date.now();
  if (nativeUsage.pending) return nativeUsage.pending;
  if (now < nativeUsage.retryAt || now - nativeUsage.syncedAt < 3000) return;
  const override = process.env.CODEX_PROXY_OPENCODE_DB;
  if (override === "off" || (!override && !globalThis.__codexProxyPluginCtx)) return;
  const file = override || path.join(process.env.XDG_DATA_HOME || path.join(HOME, ".local", "share"), "opencode", "opencode.db");
  if (!fs.existsSync(file)) return;
  nativeUsage.pending = readNativeUsage(file, now).catch((e) => {
    // Older OpenCode schemas and temporary locks must not break proxy reports.
    nativeUsage.retryAt = Date.now() + 60_000;
    log(`native OpenAI usage unavailable: ${e?.message || e}`);
  }).finally(() => { nativeUsage.pending = null; });
  return nativeUsage.pending;
}

// API-equivalent USD pricing per 1M tokens (models.dev `openai` catalog, Dec 2026).
// ChatGPT subscriptions are flat-rate; this is the estimated cost of the same tokens
// on the OpenAI API, shown in the dashboard for comparison.
const DEFAULT_PRICING = {
  "gpt-6.3-astra": { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, tiers: [{ above: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }] },
  "gpt-6.2-astra": { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, tiers: [{ above: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }] },
  "gpt-6.2-sol": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, tiers: [{ above: 272000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }] },
  "gpt-6.1-sol": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, tiers: [{ above: 272000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }] },
  "gpt-6.1-terra": { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25, tiers: [{ above: 272000, input: 2, output: 7.5, cacheRead: 0.1, cacheWrite: 2.5 }] },
  "gpt-6-astra": { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5, tiers: [{ above: 272000, input: 20, output: 75, cacheRead: 2, cacheWrite: 25 }] },
  "gpt-6-sol": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5, tiers: [{ above: 272000, input: 4, output: 15, cacheRead: 0.4, cacheWrite: 5 }] },
  "gpt-6-luna": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, tiers: [{ above: 272000, input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 }] },
  "gpt-5.6-sol": { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25, tiers: [{ above: 272000, input: 10, output: 45, cacheRead: 1, cacheWrite: 12.5 }] },
  "gpt-5.6-terra": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5, tiers: [{ above: 272000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 5 }] },
  "gpt-5.6-luna": { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25, tiers: [{ above: 272000, input: 0.4, output: 1.8, cacheRead: 0.04, cacheWrite: 0.5 }] },
  "gpt-5.5": { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0, tiers: [{ above: 272000, input: 10, output: 45, cacheRead: 1, cacheWrite: 0 }] },
  "gpt-reserve": { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 },
  "codex-auto-review": { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 },
};

function loadPricing() {
  const table = JSON.parse(JSON.stringify(DEFAULT_PRICING));
  // CODEX_PROXY_PRICING="model=in/out/cached[/write],model2=..." (USD per 1M tokens)
  const raw = process.env.CODEX_PROXY_PRICING || "";
  for (const part of raw.split(",")) {
    const m = part.trim().match(/^([^=]+)=([\d.]+)\/([\d.]+)\/([\d.]+)(?:\/([\d.]+))?$/);
    if (!m) continue;
    const model = m[1].trim().toLowerCase().replace(/^codex\//, "");
    table[model] = { input: Number(m[2]), output: Number(m[3]), cacheRead: Number(m[4]), cacheWrite: m[5] !== undefined ? Number(m[5]) : Number(m[4]) };
  }
  return table;
}

const PRICING = loadPricing();

function pricingFor(model) {
  const id = String(model || "").toLowerCase().replace(/^codex\//, "");
  return PRICING[id] || PRICING[id.replace(/-fast$/, "")] || null;
}

// Older 6.x models are hidden in OpenCode by default: all 6.0 models, plus any
// 6.2 model that has a 6.3 counterpart (e.g. gpt-6.2-astra when gpt-6.3-astra
// exists). They stay callable through the proxy and can be re-enabled in config.
function isDefaultDisabledModel(id, allSlugs = [], displayName = "") {
  const model = String(id || "").toLowerCase();
  if (model.endsWith("-fast") || /\bFast\b/i.test(displayName)) return true;
  if (model.startsWith("gpt-6-")) return true;
  const m = /^gpt-6\.2-(.+)$/.exec(model);
  if (m && allSlugs.includes(`gpt-6.3-${m[1]}`)) return true;
  return false;
}

// OpenCode V2 Model.Info cost is a tier array: base rates first, then context
// threshold tiers ({ tier: { type: "context", size } }). USD per 1M tokens.
function opencodeCostFor(model) {
  const p = pricingFor(model);
  const base = p
    ? { input: p.input, output: p.output, cache: { read: p.cacheRead ?? 0, write: p.cacheWrite ?? 0 } }
    : { input: 0, output: 0, cache: { read: 0, write: 0 } };
  const tiers = p && Array.isArray(p.tiers)
    ? p.tiers.map((t) => ({
        tier: { type: "context", size: t.above },
        input: t.input,
        output: t.output,
        cache: { read: t.cacheRead ?? 0, write: t.cacheWrite ?? 0 },
      }))
    : [];
  return [base, ...tiers];
}

// Estimated USD cost of one request's token usage. Unknown models cost 0.
function estimateCost(model, u) {
  const p = pricingFor(model);
  if (!p) return 0;
  const input = Number(u?.input) || 0;
  const output = Number(u?.output) || 0;
  const cached = Math.min(input, Math.max(0, Number(u?.cached) || 0));
  const cacheWrite = Math.min(Math.max(0, input - cached), Math.max(0, Number(u?.cacheWrite) || 0));
  let rates = p;
  if (Array.isArray(p.tiers)) {
    for (const t of p.tiers) if (input > t.above) rates = { ...p, ...t };
  }
  const uncached = Math.max(0, input - cached - cacheWrite);
  const cost = (
    uncached * rates.input +
    cached * rates.cacheRead +
    cacheWrite * (rates.cacheWrite ?? 0) +
    output * rates.output
  ) / 1_000_000;
  return +cost.toFixed(8);
}

function recordCost(r) {
  return typeof r?.cost === "number" && Number.isFinite(r.cost) ? r.cost : estimateCost(r?.model, r);
}

function emptyAgg() {
  return { requests: 0, input: 0, output: 0, reasoning: 0, cached: 0, cacheWrite: 0, total: 0, cost: 0, msSum: 0, ttftSum: 0, ttftN: 0 };
}

function addAgg(agg, r, sign = 1) {
  agg.requests += sign;
  agg.input += sign * (Number(r.input) || 0);
  agg.output += sign * (Number(r.output) || 0);
  agg.reasoning += sign * (Number(r.reasoning) || 0);
  agg.cached += sign * (Number(r.cached) || 0);
  agg.cacheWrite += sign * (Number(r.cacheWrite) || 0);
  agg.total += sign * (Number(r.total) || 0);
  agg.cost += sign * recordCost(r);
  agg.msSum += sign * (Number(r.ms) || 0);
  if (sign > 0 && Number(r.ttftMs) > 0) { agg.ttftSum += Number(r.ttftMs); agg.ttftN += 1; }
}

function finalizeAgg(agg) {
  agg.cachedPct = agg.input > 0 ? +((agg.cached / agg.input) * 100).toFixed(2) : 0;
  agg.avgMs = agg.requests > 0 ? Math.round(agg.msSum / agg.requests) : 0;
  agg.ttftMs = agg.ttftN > 0 ? Math.round(agg.ttftSum / agg.ttftN) : 0;
  agg.cost = +(Number(agg.cost) || 0).toFixed(6);
  return agg;
}

function utcDayStart(now = Date.now()) {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function addToLifetime(map, r) {
  const key = r.model || "unknown";
  if (!map[key]) map[key] = emptyAgg();
  addAgg(map[key], r, 1);
}

function normalizeUsage(raw) {
  if (!isPlainObject(raw)) return { input: 0, output: 0, reasoning: 0, cached: 0, cacheWrite: 0, total: 0 };
  const input = Number(raw.input_tokens ?? raw.prompt_tokens) || 0;
  const output = Number(raw.output_tokens ?? raw.completion_tokens) || 0;
  const total = Number(raw.total_tokens) || input + output;
  const inpDetails = raw.input_tokens_details || raw.prompt_tokens_details || {};
  const outDetails = raw.output_tokens_details || raw.completion_tokens_details || {};
  const cached = Number(inpDetails.cached_tokens) || 0;
  const cacheWrite = Number(inpDetails.cache_write_tokens) || 0;
  const reasoning = Number(outDetails.reasoning_tokens) || 0;
  return { input, output, reasoning, cached, cacheWrite, total };
}

function recordUsage(rec) {
  loadUsage();
  const r = { t: Date.now(), ...rec };
  if (typeof r.cost !== "number" || !Number.isFinite(r.cost)) r.cost = estimateCost(r.model, r);
  usage.records.push(r);
  addToLifetime(usage.lifetime, r);
  try {
    ensureDirFor(USAGE_JSONL);
    fs.appendFileSync(USAGE_JSONL, JSON.stringify(r) + "\n");
  } catch (e) { log(`usage append failed: ${e?.message || e}`); }
  // prune
  try {
    const st = fs.statSync(USAGE_JSONL);
    if (st.size > USAGE_MAX_BYTES) rewriteUsageFile();
  } catch {}
  if (!usage.writeTimer) {
    usage.writeTimer = setTimeout(() => {
      usage.writeTimer = null;
      try {
        atomicWriteFile(USAGE_JSON, JSON.stringify({ updated: Date.now(), lifetime: usage.lifetime, requests: usage.records.length }, null, 2) + "\n");
      } catch {}
    }, 2000);
    usage.writeTimer.unref?.();
  }
}

function rewriteUsageFile() {
  const cutoff = Date.now() - USAGE_RETENTION_MS;
  usage.records = usage.records.filter((r) => r.t >= cutoff);
  try {
    atomicWriteFile(USAGE_JSONL, usage.records.map((r) => JSON.stringify(r)).join("\n") + (usage.records.length ? "\n" : ""));
  } catch {}
}

function usageReport() {
  loadUsage();
  const records = usageRecords();
  const now = Date.now();
  const sinceMap = {
    "24u": utcDayStart(now),
    "24h": now - 24 * 3600 * 1000,
    "7d": now - 7 * 24 * 3600 * 1000,
    "30d": now - 30 * 24 * 3600 * 1000,
    all: 0,
  };
  const out = { proxy: "codex-proxy", updated: now, windows: {}, models: {}, lifetime: {}, refreshed: usage.refreshed, identities: accounts.size, pricing: PRICING };
  for (const [name, since] of Object.entries(sinceMap)) {
    const agg = emptyAgg();
    const perModel = {};
    const perAccount = {};
    for (const r of records) {
      if (r.t < since) continue;
      addAgg(agg, r, 1);
      const mk = r.model || "unknown";
      if (!perModel[mk]) perModel[mk] = emptyAgg();
      addAgg(perModel[mk], r, 1);
      const ak = usageAccountLabel(r) || r.account || "unknown";
      if (!perAccount[ak]) perAccount[ak] = emptyAgg();
      addAgg(perAccount[ak], r, 1);
    }
    finalizeAgg(agg);
    for (const v of Object.values(perModel)) finalizeAgg(v);
    for (const v of Object.values(perAccount)) finalizeAgg(v);
    out.windows[name] = { ...agg, perModel, perAccount };
    out.models[name] = perModel;
  }
  out.lifetime = out.windows.all.perModel;
  return out;
}

// ---- time series (dashboard + /usage/series) ------------------------------

function seriesWindowFor(key) {
  const now = Date.now();
  switch (key) {
    case "24u": return { since: utcDayStart(now), bucketMs: 3600000 };
    case "24h": return { since: now - 24 * 3600000, bucketMs: 3600000 };
    case "7d": return { since: now - 7 * 24 * 3600000, bucketMs: 6 * 3600000 };
    case "30d": return { since: now - 30 * 24 * 3600000, bucketMs: 24 * 3600000 };
    default: {
      const first = Math.min(usage.records[0]?.t ?? now, nativeUsage.records[0]?.t ?? now);
      const span = Math.max(24 * 3600000, now - first);
      const bucketMs = span > 120 * 24 * 3600000
        ? Math.ceil(span / 120 / 86400000) * 86400000
        : 24 * 3600000;
      return { since: Math.min(first, now), bucketMs };
    }
  }
}

function seriesReport(windowKey = "24h", bucketOverride = 0) {
  loadUsage();
  const now = Date.now();
  const w = seriesWindowFor(windowKey);
  const bucketMs = Number(bucketOverride) > 0 ? Math.round(Number(bucketOverride)) : w.bucketMs;
  const since = w.since;
  const count = Math.max(1, Math.min(240, Math.ceil((now - since) / bucketMs) + 1));
  const start = Math.floor(since / bucketMs) * bucketMs;
  const buckets = Array.from({ length: count }, (_, i) => ({
    t: start + i * bucketMs, requests: 0, input: 0, output: 0, reasoning: 0, cached: 0, tokens: 0, cost: 0, byModel: {},
  }));
  for (const r of usageRecords()) {
    if (r.t < since) continue;
    const idx = Math.min(count - 1, Math.floor((r.t - start) / bucketMs));
    if (idx < 0) continue;
    const b = buckets[idx];
    const inp = Number(r.input) || 0;
    const out = Number(r.output) || 0;
    b.requests += 1;
    b.input += inp;
    b.output += out;
    b.reasoning += Number(r.reasoning) || 0;
    b.cached += Number(r.cached) || 0;
    b.tokens += inp + out;
    b.cost += recordCost(r);
    const mk = r.model || "unknown";
    b.byModel[mk] = (b.byModel[mk] || 0) + inp + out;
  }
  for (const b of buckets) b.cost = +b.cost.toFixed(6);
  return { proxy: "codex-proxy", window: windowKey, since, updated: now, bucketMs, identities: accounts.size, buckets };
}

// Time-binned usage for the Desktop tab's "Over time" strip: records folded into
// `binCount` even buckets, each naming its token-dominant model.
function panelSeriesReport(windowName = "24h", binCount = 36) {
  loadUsage();
  const now = Date.now();
  const starts = {
    "24u": utcDayStart(now),
    "24h": now - 24 * 3600000,
    "7d": now - 7 * 24 * 3600000,
    "30d": now - 30 * 24 * 3600000,
  };
  if (!Object.prototype.hasOwnProperty.call(starts, windowName)) return null;
  const since = starts[windowName];
  const bins = Math.max(1, Math.min(120, Math.round(Number(binCount) || 36)));
  const binMs = Math.max(1, now - since) / bins;
  const out = { window: windowName, from: since, to: now, binMs, bins: [] };
  for (let i = 0; i < bins; i++) {
    out.bins.push({
      start: since + i * binMs, end: since + (i + 1) * binMs,
      requests: 0, tokens: 0, input: 0, output: 0, cached: 0, cost: 0, model: null,
    });
  }
  const byModel = new Array(bins);
  for (const r of usageRecords()) {
    if (r.t < since || r.t > now) continue;
    const bi = Math.min(bins - 1, Math.floor((r.t - since) / binMs));
    if (bi < 0) continue;
    const b = out.bins[bi];
    const inp = Number(r.input) || 0;
    const outTok = Number(r.output) || 0;
    const tokens = inp + outTok;
    b.requests += 1;
    b.tokens += tokens;
    b.input += inp;
    b.output += outTok;
    b.cached += Number(r.cached) || 0;
    b.cost += recordCost(r);
    const models = (byModel[bi] ||= {});
    const mk = r.model || "unknown";
    models[mk] = (models[mk] || 0) + tokens;
  }
  out.bins.forEach((b, i) => {
    b.cost = +b.cost.toFixed(6);
    let best = null;
    let bestTokens = -1;
    for (const [m, tokens] of Object.entries(byModel[i] || {})) {
      if (tokens > bestTokens) { bestTokens = tokens; best = m; }
    }
    b.model = best;
  });
  return out;
}

function statusReport() {
  ensureAccountsFresh();
  expireFastMode();
  loadUsage();
  const now = Date.now();
  const today = usageRecords().filter((r) => now - r.t < 24 * 3600 * 1000);
  const todayAgg = emptyAgg();
  for (const r of today) addAgg(todayAgg, r, 1);
  const live = [];
  for (const [sid, s] of sessions) {
    if (now - s.last <= SESSION_LIVE_MS) live.push({ session: sid, ...s });
  }
  live.sort((a, b) => b.last - a.last);
  return {
    service: "codex-proxy",
    version: VERSION,
    fastMode: fastMode.enabled,
    fastPromoUntil: Date.now() < FAST_PROMO_END ? FAST_PROMO_END : null,
    fastModels: catalogModelsSync().filter(supportsFast).map(m => m.slug),
    active: runtime.active,
    streams: runtime.streams.size,
    retries: runtime.retries,
    attempts: runtime.attempts,
    model: runtime.model,
    updated: runtime.updated,
    upstream: UPSTREAM_BASE,
    accounts: visibleAccounts().map(accountSummary),
    pins: [...pins].map(([sid, p]) => ({ session: sid, account: (visibleAccountFor(p.account) || { id: p.account }).id, ts: p.ts })),
    sessions: live.slice(0, 50),
    today: todayAgg,
    refreshed: usage.refreshed,
    catalog: { count: catalogModelsSync().length, source: catalog.source, fetchedAt: catalog.fetchedAt },
    recentErrors: runtime.recentErrors.slice(0, 10),
  };
}

// ---------------------------------------------------------------------------
// Request normalisation: OpenAI Responses -> Codex dialect
// ---------------------------------------------------------------------------

const ALLOWED_OPTIONAL_INCLUDES = ["web_search_call.action.sources", "web_search_call.results", "output.encrypted_content"];

function normalizeInclude(raw) {
  const values = Array.isArray(raw) ? raw.filter((v) => typeof v === "string") : [];
  const keep = values.filter((v) => ALLOWED_OPTIONAL_INCLUDES.includes(v));
  return ["reasoning.encrypted_content", ...[...new Set(keep)].sort((a, b) => ALLOWED_OPTIONAL_INCLUDES.indexOf(a) - ALLOWED_OPTIONAL_INCLUDES.indexOf(b))];
}

function normalizeResponsesBody(input, { sessionID, model } = {}) {
  if (!isPlainObject(input)) throw new Error("request body must be a JSON object");
  const body = JSON.parse(JSON.stringify(input));
  const requestedModel = (model || (typeof body.model === "string" ? body.model.replace(/^codex\//, "") : "")).trim();
  if (!requestedModel) throw new Error("model is required");
  body.model = requestedModel;

  if (typeof body.input === "string") {
    body.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: body.input }] }];
  } else if (isPlainObject(body.input)) {
    body.input = [body.input];
  }
  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (!isPlainObject(item)) continue;
      if (item.role === "system") item.role = "developer";
      if (item.type === "function_call" && (item.arguments === "" || item.arguments == null)) item.arguments = "{}";
    }
  }

  body.stream = true;
  body.store = false;
  if (body.parallel_tool_calls === undefined) body.parallel_tool_calls = true;
  body.include = normalizeInclude(body.include);
  if (typeof body.reasoning?.effort === "string") {
    const effort = body.reasoning.effort.trim().toLowerCase();
    if (Object.hasOwn(CODEX_EFFORT_FALLBACKS, effort)) body.reasoning.effort = CODEX_EFFORT_FALLBACKS[effort];
  }

  if (body.max_output_tokens === undefined || body.max_output_tokens === null) {
    const legacy = body.max_completion_tokens ?? body.max_tokens;
    if (typeof legacy === "number") body.max_output_tokens = legacy;
  }
  if (typeof body.max_output_tokens === "number") {
    if (body.max_output_tokens > 0 && body.max_output_tokens < 16) body.max_output_tokens = 16;
  } else {
    delete body.max_output_tokens;
  }

  for (const k of [
    "max_completion_tokens", "max_tokens", "temperature", "top_p", "truncation",
    "prompt_cache_options", "prompt_cache_retention", "user", "previous_response_id",
    "stream_options", "safety_identifier", "generate",
  ]) delete body[k];

  if (typeof body.service_tier === "string") {
    const v = body.service_tier.trim().toLowerCase();
    if (["auto", "default", "flex", "priority", "fast"].includes(v)) body.service_tier = v;
    else delete body.service_tier;
  } else if (body.service_tier != null) {
    delete body.service_tier;
  }

  if (typeof body.instructions !== "string") body.instructions = body.instructions == null ? "" : String(body.instructions);
  if (!body.instructions.trim()) body.instructions = "";

  if (typeof body.prompt_cache_key !== "string" || !body.prompt_cache_key.trim()) {
    body.prompt_cache_key = stableUuid(`codex-proxy:session:${sessionID || "global"}`);
  }
  return body;
}

// ---------------------------------------------------------------------------
// Chat Completions -> Responses translation (request, non-stream and stream)
// ---------------------------------------------------------------------------

function chatContentToResponses(content, role) {
  const textType = role === "assistant" ? "output_text" : "input_text";
  if (typeof content === "string") return [{ type: textType, text: content }];
  if (!Array.isArray(content)) return content == null ? [] : [{ type: textType, text: String(content) }];
  const parts = [];
  for (const p of content) {
    if (typeof p === "string") { parts.push({ type: textType, text: p }); continue; }
    if (!isPlainObject(p)) continue;
    const t = p.type;
    if (t === "text" || t === "input_text" || t === "output_text") {
      parts.push({ type: textType, text: String(p.text ?? "") });
    } else if (t === "image_url" || t === "input_image") {
      const url = typeof p.image_url === "string" ? p.image_url : (p.image_url?.url || p.url || "");
      if (url && role === "user") parts.push({ type: "input_image", image_url: url });
    } else if (t === "image") {
      const url = p.image_url?.url || p.url || p.source?.url || "";
      if (url && role === "user") parts.push({ type: "input_image", image_url: url });
    }
  }
  return parts;
}

function chatToolsToResponses(tools) {
  if (!Array.isArray(tools)) return tools;
  return tools.map((t) => {
    if (!isPlainObject(t)) return t;
    if (t.type === "function" && isPlainObject(t.function)) {
      const fn = t.function;
      const out = { type: "function", name: fn.name, description: fn.description || "" };
      out.parameters = isPlainObject(fn.parameters) ? fn.parameters : { type: "object", properties: {} };
      if (fn.strict !== undefined) out.strict = fn.strict;
      return out;
    }
    return t;
  });
}

function chatToolChoiceToResponses(tc) {
  if (typeof tc === "string") return tc === "required" ? "required" : tc;
  if (isPlainObject(tc)) {
    if (tc.type === "function" && tc.function && typeof tc.function.name === "string") {
      return { type: "function", name: tc.function.name };
    }
    if (tc.type === "function" && typeof tc.name === "string") return { type: "function", name: tc.name };
  }
  return tc;
}

function chatToResponses(input, sessionID) {
  if (!isPlainObject(input)) throw new Error("request body must be a JSON object");
  const model = (typeof input.model === "string" ? input.model : "").replace(/^codex\//, "").trim();
  if (!model) throw new Error("model is required");
  const instructions = [];
  const responseInput = [];
  const messages = Array.isArray(input.messages) ? input.messages : [];
  for (const msg of messages) {
    if (!isPlainObject(msg)) continue;
    const role = String(msg.role || "user");
    if (role === "system" || role === "developer") {
      const txt = typeof msg.content === "string" ? msg.content : chatContentToResponses(msg.content, "user").map((p) => p.text || "").join("\n");
      if (txt) instructions.push(txt);
      continue;
    }
    if (role === "user") {
      const parts = chatContentToResponses(msg.content, "user");
      if (parts.length) responseInput.push({ type: "message", role: "user", content: parts });
      continue;
    }
    if (role === "assistant") {
      const parts = chatContentToResponses(msg.content, "assistant").filter((p) => p.text != null);
      if (parts.length) responseInput.push({ type: "message", role: "assistant", content: parts });
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (!isPlainObject(tc) || !tc.function) continue;
          let args = tc.function.arguments;
          if (typeof args !== "string") args = JSON.stringify(args ?? {});
          if (!args.trim()) args = "{}";
          responseInput.push({ type: "function_call", call_id: tc.id || `call_${sha1hex(JSON.stringify(tc)).slice(0, 12)}`, name: tc.function.name, arguments: args });
        }
      }
      continue;
    }
    if (role === "tool") {
      const output = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
      responseInput.push({ type: "function_call_output", call_id: msg.tool_call_id || msg.tool_call?.id || "", output });
      continue;
    }
  }
  const body = {
    model,
    instructions: instructions.join("\n\n"),
    input: responseInput,
    stream: input.stream === true,
    tools: chatToolsToResponses(input.tools) || [],
  };
  if (input.tool_choice !== undefined) body.tool_choice = chatToolChoiceToResponses(input.tool_choice);
  if (input.parallel_tool_calls !== undefined) body.parallel_tool_calls = input.parallel_tool_calls !== false;
  if (input.max_completion_tokens !== undefined) body.max_completion_tokens = input.max_completion_tokens;
  else if (input.max_tokens !== undefined) body.max_tokens = input.max_tokens;
  if (typeof input.reasoning_effort === "string" && input.reasoning_effort && input.reasoning_effort !== "none") {
    body.reasoning = { effort: input.reasoning_effort, summary: "auto" };
  } else if (isPlainObject(input.reasoning)) {
    body.reasoning = input.reasoning;
  }
  if (typeof input.service_tier === "string") body.service_tier = input.service_tier;
  if (isPlainObject(input.text)) body.text = input.text;
  if (isPlainObject(input.response_format)) {
    const rf = input.response_format;
    if (rf.type === "json_schema" && isPlainObject(rf.json_schema)) {
      body.text = { ...(isPlainObject(body.text) ? body.text : {}), format: { type: "json_schema", name: rf.json_schema.name || "response", schema: rf.json_schema.schema, strict: rf.json_schema.strict } };
    } else if (rf.type === "json_object") {
      body.text = { ...(isPlainObject(body.text) ? body.text : {}), format: { type: "json_object" } };
    }
  }
  const out = normalizeResponsesBody(body, { sessionID, model });
  if (input.stream === true) out.stream = true;
  return out;
}

function chatUsageFromResponses(raw) {
  const u = normalizeUsage(raw);
  return {
    prompt_tokens: u.input,
    completion_tokens: u.output,
    total_tokens: u.total,
    prompt_tokens_details: { cached_tokens: u.cached },
    completion_tokens_details: { reasoning_tokens: u.reasoning },
  };
}

function responseOutputText(resp) {
  let text = "";
  for (const item of Array.isArray(resp?.output) ? resp.output : []) {
    if (item?.type !== "message") continue;
    for (const part of Array.isArray(item.content) ? item.content : []) {
      if (part?.type === "output_text" && typeof part.text === "string") text += part.text;
      else if (typeof part?.text === "string" && part.type !== "refusal") text += part.text;
    }
  }
  return text;
}

function responseReasoningText(resp) {
  let text = "";
  for (const item of Array.isArray(resp?.output) ? resp.output : []) {
    if (item?.type !== "reasoning") continue;
    if (Array.isArray(item.summary)) {
      for (const s of item.summary) if (typeof s?.text === "string") text += (text ? "\n\n" : "") + s.text;
    }
  }
  return text;
}

function responseToolCalls(resp) {
  const calls = [];
  for (const item of Array.isArray(resp?.output) ? resp.output : []) {
    if (item?.type === "function_call") {
      calls.push({ id: item.call_id || item.id || `call_${calls.length}`, type: "function", function: { name: item.name || "", arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments || {}) } });
    }
  }
  return calls;
}

function chatFinishReason(resp, hasTools) {
  if (resp?.status === "incomplete") {
    return resp.incomplete_details?.reason === "content_filter" ? "content_filter" : "length";
  }
  return hasTools ? "tool_calls" : "stop";
}

function chatCompletionFromResponse(resp, requestedModel) {
  const text = responseOutputText(resp);
  const reasoning = responseReasoningText(resp);
  const toolCalls = responseToolCalls(resp);
  const finish = chatFinishReason(resp, toolCalls.length);
  const message = { role: "assistant", content: text || null };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) message.tool_calls = toolCalls;
  return {
    id: resp?.id || `resp_${Date.now()}`,
    object: "chat.completion",
    created: resp?.created_at || Math.floor(Date.now() / 1000),
    model: requestedModel || resp?.model || "codex",
    choices: [{ index: 0, message, finish_reason: finish }],
    usage: chatUsageFromResponses(resp?.usage),
  };
}

function createChatStreamSink(res, requestedModel) {
  let started = false;
  let id = `chatcmpl_${Date.now()}`;
  let created = Math.floor(Date.now() / 1000);
  let model = requestedModel || "codex";
  let toolIndexByItem = new Map();
  let toolArgsSent = new Map();
  let nextToolIndex = 0;
  let finishSent = false;
  let ended = false;
  const write = (obj) => { if (!ended) try { res.write(`data: ${typeof obj === "string" ? obj : JSON.stringify(obj)}\n\n`); } catch {} };
  const chunk = (delta, finishReason = null, extra = null) => {
    const c = { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finishReason }] };
    if (extra) Object.assign(c, extra);
    write(c);
  };
  const ensureStarted = (resp) => {
    if (resp && typeof resp.id === "string") id = resp.id;
    if (resp && Number.isFinite(resp.created_at)) created = resp.created_at;
    if (resp && typeof resp.model === "string" && resp.model) model = resp.model;
    if (started) return;
    started = true;
    chunk({ role: "assistant", content: "" });
  };
  return {
    onEvent(j) {
      if (!j || typeof j !== "object") return;
      if (j.type === "response.created" || j.type === "response.in_progress") {
        ensureStarted(j.response);
        return;
      }
      ensureStarted(j.response);
      if (j.type === "response.output_text.delta" && typeof j.delta === "string") {
        chunk({ content: j.delta });
        return;
      }
      if ((j.type === "response.reasoning_summary_text.delta" || j.type === "response.reasoning_text.delta" || j.type === "response.reasoning_summary.delta") && typeof j.delta === "string") {
        chunk({ reasoning_content: j.delta });
        return;
      }
      if (j.type === "response.output_item.added" && j.item?.type === "function_call") {
        const item = j.item;
        const idx = nextToolIndex++;
        toolIndexByItem.set(item.id || `${idx}`, idx);
        chunk({ tool_calls: [{ index: idx, id: item.call_id || item.id || `call_${idx}`, type: "function", function: { name: item.name || "", arguments: "" } }] });
        toolArgsSent.set(item.id || `${idx}`, "");
        return;
      }
      if (j.type === "response.output_item.done" && j.item?.type === "function_call") {
        const item = j.item;
        const key = item.id || item.call_id;
        let idx = toolIndexByItem.get(key);
        if (idx === undefined) {
          idx = nextToolIndex++;
          toolIndexByItem.set(key, idx);
          chunk({ tool_calls: [{ index: idx, id: item.call_id || item.id || `call_${idx}`, type: "function", function: { name: item.name || "", arguments: "" } }] });
          toolArgsSent.set(key, "");
        }
        const sent = toolArgsSent.get(key) || "";
        const full = typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments || {});
        if (full && full.length > sent.length && full.startsWith(sent)) {
          chunk({ tool_calls: [{ index: idx, function: { arguments: full.slice(sent.length) } }] });
          toolArgsSent.set(key, full);
        }
        return;
      }
      if (j.type === "response.function_call_arguments.delta" && typeof j.delta === "string") {
        let idx = toolIndexByItem.get(j.item_id);
        if (idx === undefined) {
          idx = nextToolIndex++;
          toolIndexByItem.set(j.item_id, idx);
          toolArgsSent.set(j.item_id, "");
        }
        toolArgsSent.set(j.item_id, (toolArgsSent.get(j.item_id) || "") + j.delta);
        chunk({ tool_calls: [{ index: idx, function: { arguments: j.delta } }] });
        return;
      }
      if (j.type === "response.completed" || j.type === "response.incomplete") {
        const resp = j.response || {};
        const hasTools = responseToolCalls(resp).length > 0;
        const finish = chatFinishReason(resp, hasTools);
        if (!finishSent) {
          finishSent = true;
          chunk({}, finish, { usage: chatUsageFromResponses(resp.usage) });
        }
        if (!ended) { write("[DONE]"); ended = true; }
        return;
      }
    },
    onError(message, code) {
      if (!ended) {
        write({ error: { message: String(message || "upstream error"), type: "upstream_error", code: code || null } });
        write("[DONE]");
        ended = true;
      }
    },
    onDone() {
      if (!finishSent && !ended) {
        finishSent = true;
        chunk({}, "stop");
      }
      if (!ended) { write("[DONE]"); ended = true; }
    },
  };
}

// ---------------------------------------------------------------------------
// SSE parsing + upstream attempt
// ---------------------------------------------------------------------------

function createSseParser(handlers) {
  let pending = "";
  let rawLines = [];
  let dataLines = [];
  let eventName = "";
  const dispatch = () => {
    if (dataLines.length) {
      const dataRaw = dataLines.join("\n");
      const raw = `${rawLines.join("\n")}\n`;
      let json = null;
      try { json = JSON.parse(dataRaw); } catch {}
      handlers.onEvent({ raw, json, dataRaw, event: eventName || null });
    }
    rawLines = [];
    dataLines = [];
    eventName = "";
  };
  const processLine = (line) => {
    rawLines.push(line);
    if (line === "") { dispatch(); return; }
    if (line.startsWith(":")) return;
    if (line.startsWith("event:")) { eventName = line.slice(6).trim(); return; }
    if (line.startsWith("data:")) { dataLines.push(line.slice(5).replace(/^ /, "")); return; }
  };
  return {
    push(text) {
      pending += text;
      let idx;
      while ((idx = pending.indexOf("\n")) >= 0) {
        let line = pending.slice(0, idx);
        pending = pending.slice(idx + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        processLine(line);
      }
    },
    end() {
      if (pending) {
        let line = pending;
        pending = "";
        if (line.endsWith("\r")) line = line.slice(0, -1);
        processLine(line);
      }
      dispatch();
    },
  };
}

const OUTPUT_TRIGGER_TYPES = new Set([
  "response.output_item.added",
  "response.output_text.delta",
  "response.output_text.done",
  "response.reasoning_summary_text.delta",
  "response.reasoning_text.delta",
  "response.reasoning_summary_part.added",
  "response.function_call_arguments.delta",
  "response.output_item.done",
  "response.completed",
  "response.incomplete",
]);

function extractInBandError(j) {
  let code = null, message = null;
  if (j.type === "error") {
    code = j.code || j.error?.code || j.error?.type || null;
    message = j.message || j.error?.message || j.error || "upstream error";
  } else if (j.type === "response.failed") {
    const err = j.response?.error || {};
    code = err.code || err.type || null;
    message = err.message || j.response?.incomplete_details?.reason || "response failed";
  }
  const text = `${code || ""} ${message || ""}`.toLowerCase();
  const terminalRe = /(context.?length|context_window|invalid.?request|model.?not.?found|not supported|invalid.?argument|unsupported|content.?policy|safety|bad.?request|insufficient_quota|unauthorized|authentication|invalid.?api.?key|previous_response)/;
  const retryRe = /(rate.?limit|usage.?limit|too many requests|quota|overloaded|server.?error|internal|temporar|try again|unavailable|timeout|capacity|stream|connection|closed|eof)/;
  let retryable = retryRe.test(text) && !terminalRe.test(text);
  if (code && /^(usage_limit_reached|rate_limit_exceeded|rate_limit|server_error|overloaded_error|slow_down)$/i.test(code)) retryable = true;
  const rateLimited = /rate.?limit|usage.?limit|too many requests/.test(text);
  if (rateLimited) retryable = true;
  return { code, message, retryable, rateLimited };
}

function isUsageLimitResult(result) {
  if (!result) return false;
  if (result.rateLimited) return true;
  const text = `${result.code || ""} ${result.message || ""} ${result.bodyText || ""}`.toLowerCase();
  return /usage.?limit|rate.?limit|too many requests/.test(text);
}

// True for actual plan-usage exhaustion errors (not transient rate limits).
function isQuotaLimitError(result) {
  if (!result) return false;
  const text = `${result.code || ""} ${result.message || ""}`.toLowerCase();
  return /usage.?limit|usage_limit_reached|subscription_sharing_usage_limit|chatgpt usage limit/.test(text);
}

function rateLimitCooldown(err, j, headers) {
  const now = Date.now();
  const absolute = epochMs(err?.resets_at ?? err?.resetsAt ?? j?.resets_at ?? j?.resetsAt);
  const seconds = Number(err?.resets_in_seconds ?? err?.resetsInSeconds ?? j?.resets_in_seconds ?? j?.resetsInSeconds);
  const retry = headers?.["retry-after"];
  const value = Array.isArray(retry) ? retry[0] : retry;
  const retryAt = Number.isFinite(Number(value)) ? now + Number(value) * 1000 : Date.parse(value);
  // A weekly window may legitimately be more than 24 hours away. Ignore
  // stale timestamps and let the caller handle a missing reset separately.
  const until = [absolute, now + seconds * 1000, retryAt].find((t) => Number.isFinite(t) && t > now);
  return until ? Math.min(until, now + 7 * 86400_000) : 0;
}

function classifyHttpFailure(status, text, headers) {
  const j = safeParseJson(text);
  const err = j?.error && !Array.isArray(j.error) ? j.error : (Array.isArray(j?.detail) ? null : j?.detail);
  const code = (isPlainObject(err) && (err.code || err.type)) || j?.code || (isPlainObject(j?.detail) ? j.detail.code : null) || null;
  let message = (isPlainObject(err) && err.message) || (typeof j?.detail === "string" ? j.detail : null) || (isPlainObject(j?.error) && j.error.message) || (j ? JSON.stringify(j).slice(0, 800) : text.slice(0, 800)) || `upstream HTTP ${status}`;
  if (status === 401) return { ok: false, status, unauthorized: true, retryable: true, code: code || "unauthorized", message, bodyText: text, type: "authentication_error" };
  const limitText = `${code || ""} ${message || ""}`;
  const isLimitError = /(usage.?limit|rate.?limit|too many requests)/i.test(limitText);
  if (status === 429 || isLimitError) {
    const cooldownUntil = rateLimitCooldown(err, j, headers) || (/usage.?limit/i.test(limitText) ? 0 : Date.now() + 5 * 60_000);
    return { ok: false, status, rateLimited: true, retryable: true, code: code || "rate_limit_exceeded", message, bodyText: text, cooldownUntil, type: "rate_limit_error" };
  }
  if (status >= 500) return { ok: false, status, retryable: true, code: code || `http_${status}`, message, bodyText: text, type: "server_error" };
  return { ok: false, status, terminal: true, retryable: false, code: code || `http_${status}`, message, bodyText: text, type: "invalid_request_error" };
}

function isTokenSharingAccount(acc) {
  return !!acc && acc.format === "opencode" && acc.opencodeMethod === "chatgpt-token-sharing";
}

function upstreamHeadersFor(acc, token, sessionID, model, serviceTier) {
  const cacheKey = stableUuid(`codex-proxy:session:${sessionID}`);
  if (isTokenSharingAccount(acc)) {
    // Same request shape OpenCode's built-in ChatGPT provider sends to
    // https://api.openai.com/v1/responses for chatgpt-token-sharing credentials.
    return {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      Authorization: `Bearer ${token}`,
      "User-Agent": USER_AGENT_DEFAULT,
      Connection: "Keep-Alive",
      "Accept-Encoding": "identity",
      "session-id": cacheKey,
      "thread-id": cacheKey,
      "x-client-request-id": cacheKey,
    };
  }
  const h = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    Authorization: `Bearer ${token}`,
    Originator: ORIGINATOR,
    "User-Agent": USER_AGENT_DEFAULT,
    Version: CLIENT_VERSION,
    Connection: "Keep-Alive",
    "Accept-Encoding": "identity",
    session_id: cacheKey,
  };
  if (acc.accountId) h["ChatGPT-Account-ID"] = acc.accountId;
  h["X-Codex-Routing-Hint"] = `model=${model}${serviceTier ? `;tier=${serviceTier}` : ""}`;
  h["Session-Id"] = cacheKey;
  return h;
}

function runUpstreamAttempt({ res, acc, token, body, sessionID, model, wantsStream, chatKind, streamState, reqId, registerAbort }) {
  return new Promise((resolve) => {
    let settled = false;
    let upstreamReq = null;
    let upstreamRes = null;
    let headerTimer = null;
    let idleTimer = null;
    let committed = false;
    let decoder = null;
    let buffer = [];
    let lastSequence = 0;
    let usageData = null;
    let lastEvent = null;
    const startedAt = Date.now();
    let ttftMs = null;
    let finishedClient = false;

    const cleanup = () => {
      clearTimeout(headerTimer);
      clearTimeout(idleTimer);
      try { upstreamReq?.destroy(); } catch {}
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const emitCommitted = (ev) => {
      if (!wantsStream) return;
      if (chatKind) { streamState.chatSink.onEvent(ev.json); return; }
      if (!res.writableEnded) try { res.write(ev.raw); } catch {}
    };
    const commit = () => {
      if (committed) return;
      committed = true;
      if (streamState) {
        streamState.committed = true;
        if (streamState.keepalive) { clearInterval(streamState.keepalive); streamState.keepalive = null; }
      }
      if (wantsStream) {
        for (const ev of buffer) emitCommitted(ev);
      }
      buffer = [];
    };
    const deliverPostCommitError = (code, message) => {
      if (wantsStream) {
        if (chatKind) {
          streamState.chatSink.onError(message, code);
          streamState.chatSink.onDone();
          try { res.end(); } catch {}
        } else {
          const payload = { type: "error", code: code || "proxy_stream_interrupted", message: String(message || "upstream stream interrupted"), param: null, sequence_number: ++lastSequence };
          try { res.write(`event: error\ndata: ${JSON.stringify(payload)}\n\n`); } catch {}
          try { res.end(); } catch {}
        }
      } else if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
        try { res.end(JSON.stringify(openaiError(message || "upstream stream interrupted", "upstream_error", code))); } catch {}
      }
    };

    const url = new URL(isTokenSharingAccount(acc) ? `${OPENCODE_UPSTREAM}/responses` : `${UPSTREAM_BASE}/responses`);
    const isHttps = url.protocol === "https:";
    const reqFn = isHttps ? httpsRequest : httpRequest;
    const headers = upstreamHeadersFor(acc, token, sessionID, model, body.service_tier);
    const bodyStr = JSON.stringify(body);
    headers["Content-Length"] = Buffer.byteLength(bodyStr);

    try {
      upstreamReq = reqFn({
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port ? Number(url.port) : (isHttps ? 443 : 80),
        path: url.pathname + url.search,
        method: "POST",
        headers,
        agent: false,
      }, (upRes) => {
        upstreamRes = upRes;
        clearTimeout(headerTimer);
        const status = upRes.statusCode || 0;
        captureQuota(acc, upRes.headers);
        const resetIdle = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => { try { upRes.destroy(new Error("upstream idle timeout")); } catch {} }, UPSTREAM_IDLE_MS); idleTimer.unref?.(); };
        resetIdle();
        if (status < 200 || status >= 300) {
          const chunks = [];
          let len = 0;
          upRes.on("data", (c) => { if (len < 4 * 1024 * 1024) { chunks.push(c); len += c.length; } });
          upRes.on("end", () => {
            clearTimeout(idleTimer);
            const text = Buffer.concat(chunks).toString("utf8");
            const f = classifyHttpFailure(status, text, upRes.headers);
            f.accountId = acc.id;
            finish(f);
          });
          upRes.on("error", (e) => finish({ ok: false, retryable: true, status: 502, code: "upstream_response_error", message: e?.message || "upstream response error", type: "upstream_error", accountId: acc.id }));
          return;
        }
        const ct = String(upRes.headers["content-type"] || "");
        if (!/text\/event-stream/i.test(ct) && /json/i.test(ct)) {
          // 200 with a JSON body: possibly a non-SSE error payload or a complete response.
          const chunks = [];
          upRes.on("data", (c) => chunks.push(c));
          upRes.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            const j = safeParseJson(text);
            if (j && j.object === "response" && Array.isArray(j.output) && !j.error && j.status !== "failed") {
              // Complete response object
              const usageN = normalizeUsage(j.usage);
              if (wantsStream) {
                if (!committed) commit();
                const created = { type: "response.completed", response: j };
                emitCommitted({ raw: `data: ${JSON.stringify(created)}\n\n`, json: created });
              }
              finish({ ok: true, response: j, usage: usageN, model: j.model || model, ttftMs, ms: Date.now() - startedAt, attemptsEvents: 0, lastSequence });
            } else {
              const errObj = j?.error || j || {};
              const code = errObj.code || errObj.type || "invalid_response_body";
              const message = errObj.message || text.slice(0, 500) || "upstream returned JSON instead of SSE";
              if (isUsageLimitResult({ code, message })) {
                finish({ ...classifyHttpFailure(429, text, upRes.headers), accountId: acc.id });
                return;
              }
              const retryable = /rate.?limit|usage.?limit|overload|temporar|try again|server.?error/i.test(`${code} ${message}`);
              if (retryable) finish({ ok: false, retryable: true, status: 502, code, message, type: "upstream_error", accountId: acc.id });
              else finish({ ok: false, terminal: true, retryable: false, status: 502, code, message, type: "upstream_error", accountId: acc.id });
            }
          });
          upRes.on("error", (e) => finish({ ok: false, retryable: true, status: 502, code: "upstream_response_error", message: e?.message || "upstream response error", type: "upstream_error", accountId: acc.id }));
          return;
        }

        decoder = new TextDecoder();
        const parser = createSseParser({
          onEvent(ev) {
            if (settled) return;
            lastEvent = ev;
            const j = ev.json;
            if (!j || typeof j !== "object" || typeof j.type !== "string") {
              if (committed) { log(`dropped invalid SSE event (${reqId}): ${String(ev.dataRaw || "").slice(0, 160)}`); return; }
              finish({ ok: false, retryable: true, status: 502, code: "invalid_stream_event", message: "upstream sent an invalid SSE payload", type: "upstream_error", accountId: acc.id });
              return;
            }
            if (Number.isFinite(j.sequence_number)) lastSequence = Math.max(lastSequence, j.sequence_number);
            if (j.type === "codex.rate_limits") {
              // Dedicated meters (e.g. code review) do not consume plan quota.
              if (!j.metered_limit_name || j.metered_limit_name === "codex") captureQuotaWindows(acc, j.rate_limits, j.plan_type);
              return;
            }
            if (j.type === "error" || j.type === "response.failed") {
              const info = extractInBandError(j);
              const cooldownUntil = info.rateLimited ? rateLimitCooldown(j.response?.error || j.error, j, upRes.headers) : 0;
              if (!committed) {
                if (info.retryable) {
                  finish({ ok: false, retryable: true, rateLimited: info.rateLimited, status: info.rateLimited ? 429 : 502, code: info.code || "upstream_error", message: info.message || "upstream error", type: info.rateLimited ? "rate_limit_error" : "upstream_error", cooldownUntil, accountId: acc.id });
                  return;
                }
                // terminal in-band error: surface it as-is to the client
                if (wantsStream) {
                  if (chatKind) { streamState.chatSink.onError(info.message, info.code); streamState.chatSink.onDone(); try { res.end(); } catch {} }
                  else { if (streamState?.keepalive) { clearInterval(streamState.keepalive); streamState.keepalive = null; } try { res.write(ev.raw); res.end(); } catch {} }
                } else if (!res.headersSent) {
                  res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
                  try { res.end(JSON.stringify(openaiError(info.message || "upstream error", "invalid_request_error", info.code))); } catch {}
                }
                finishedClient = true;
                finish({ ok: false, terminal: true, delivered: true, status: 400, code: info.code, message: info.message, accountId: acc.id });
                return;
              }
              // post-commit error: forward it as-is (responses) / as chat error
              if (wantsStream) {
                if (chatKind) { streamState.chatSink.onError(info.message, info.code); streamState.chatSink.onDone(); try { res.end(); } catch {} }
                else { try { res.write(ev.raw); res.end(); } catch {} }
                finishedClient = true;
              }
              finish({ ok: false, committed: true, delivered: true, status: info.rateLimited ? 429 : 502, code: info.code || "upstream_error", message: info.message, rateLimited: info.rateLimited, cooldownUntil, accountId: acc.id });
              return;
            }
            if (j.type === "response.completed" || j.type === "response.incomplete") {
              const resp = j.response || {};
              usageData = normalizeUsage(resp.usage);
              lastEvent = ev;
              if (wantsStream) {
                if (!committed) commit();
                emitCommitted(ev);
                if (chatKind) streamState.chatSink.onDone();
                try { res.end(); } catch {}
                finishedClient = true;
              }
              finish({ ok: true, terminalEvent: j, response: resp, usage: usageData, model: resp.model || model, ttftMs, ms: Date.now() - startedAt, lastSequence, accountId: acc.id, lastSeq: lastSequence });
              return;
            }
            // ordinary event
            if (!OUTPUT_TRIGGER_TYPES.has(j.type)) {
              if (wantsStream) {
                if (!committed) buffer.push(ev);
                else emitCommitted(ev);
              }
              return;
            }
            // For a non-stream client nothing is visible until the terminal response is
            // built, so "committed" stays false and any failure can still be retried.
            if (ttftMs == null) ttftMs = Date.now() - startedAt;
            if (!committed && wantsStream) commit();
            if (wantsStream) emitCommitted(ev);
          },
          onInvalid() {},
        });

        upRes.on("data", (chunk) => {
          resetIdle();
          try { parser.push(decoder.decode(chunk, { stream: true })); } catch (e) { if (!committed) finish({ ok: false, retryable: true, status: 502, code: "stream_decode_error", message: String(e?.message || e), type: "upstream_error", accountId: acc.id }); }
        });
        upRes.on("end", () => {
          clearTimeout(idleTimer);
          if (settled) return;
          try { parser.push(decoder.decode()); parser.end(); } catch {}
          if (settled) return;
          if (!committed) {
            finish({ ok: false, retryable: true, status: 502, code: "stream_closed_early", message: "upstream stream closed before any output", type: "upstream_error", accountId: acc.id });
          } else {
            if (wantsStream && !finishedClient) { deliverPostCommitError("proxy_stream_closed_early", "upstream stream closed before response.completed"); finishedClient = true; }
            finish({ ok: false, committed: true, delivered: true, status: 502, code: "stream_closed_early", message: "upstream stream closed early", type: "upstream_error", accountId: acc.id });
          }
        });
        upRes.on("error", (e) => {
          clearTimeout(idleTimer);
          if (settled) return;
          if (!committed) finish({ ok: false, retryable: true, status: 502, code: "upstream_stream_error", message: e?.message || "upstream stream error", type: "upstream_error", accountId: acc.id });
          else {
            if (wantsStream && !finishedClient) { deliverPostCommitError("proxy_stream_interrupted", e?.message || "upstream stream interrupted"); finishedClient = true; }
            finish({ ok: false, committed: true, delivered: true, status: 502, code: "upstream_stream_error", message: e?.message || "upstream stream error", type: "upstream_error", accountId: acc.id });
          }
        });
      });
    } catch (e) {
      finish({ ok: false, retryable: true, status: 502, code: "upstream_request_error", message: e?.message || String(e), type: "upstream_error", accountId: acc.id });
      return;
    }

    upstreamReq.on("error", (e) => {
      if (settled) return;
      if (!committed) finish({ ok: false, retryable: true, status: 502, code: "upstream_request_error", message: e?.message || String(e), type: "upstream_error", accountId: acc.id });
      else {
        if (wantsStream && !finishedClient) { deliverPostCommitError("proxy_stream_interrupted", e?.message || "upstream request error"); finishedClient = true; }
        finish({ ok: false, committed: true, delivered: true, status: 502, code: "upstream_request_error", message: e?.message || String(e), type: "upstream_error", accountId: acc.id });
      }
    });
    headerTimer = setTimeout(() => {
      if (!settled) finish({ ok: false, retryable: true, status: 504, code: "upstream_header_timeout", message: "upstream did not send response headers in time", type: "upstream_error", accountId: acc.id });
    }, HEADER_TIMEOUT_MS);
    headerTimer.unref?.();
    if (typeof registerAbort === "function") {
      registerAbort(() => {
        if (settled) return;
        try { upstreamRes?.destroy(); } catch {}
        try { upstreamReq?.destroy(); } catch {}
      });
    }
    try { upstreamReq.end(bodyStr); } catch (e) { finish({ ok: false, retryable: true, status: 502, code: "upstream_request_error", message: e?.message || String(e), type: "upstream_error", accountId: acc.id }); }
  });
}

// ---------------------------------------------------------------------------
// HTTP handlers
// ---------------------------------------------------------------------------

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let len = 0;
    req.on("data", (c) => {
      len += c.length;
      if (len > limit) { reject(new Error("request body too large")); try { req.destroy(); } catch {} return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  if (res.writableEnded) return;
  try {
    if (!res.headersSent) res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(obj));
  } catch {}
}

function getSessionID(req, body) {
  const h = req.headers || {};
  let sid = h["x-opencode-session-id"] || h["x-opencode-session"] || h["x-session-id"] || h["x-session"] || h["session_id"] || h["session-id"];
  if (Array.isArray(sid)) sid = sid[0];
  if (!sid && isPlainObject(body)) {
    sid = body.session_id || body.sessionID || body.metadata?.session_id || body.metadata?.sessionID || null;
    if (!sid && typeof body.prompt_cache_key === "string" && /^(ses_|[0-9a-f-]{36})/.test(body.prompt_cache_key)) sid = body.prompt_cache_key;
  }
  sid = String(sid || "").trim();
  return sid ? sid.slice(0, 200) : "global";
}

function routeUrl(req) {
  try { return new URL(req.url || "/", "http://127.0.0.1"); } catch { return null; }
}

async function handleResponses(req, res, rawBody, kind) {
  const isChat = kind === "chat";
  let input;
  try { input = JSON.parse(rawBody || "{}"); } catch { return sendJson(res, 400, jsonError("invalid JSON body", "invalid_request_error", "invalid_json")); }
  if (!isPlainObject(input)) return sendJson(res, 400, jsonError("request body must be a JSON object", "invalid_request_error"));
  const sessionID = getSessionID(req, input);
  const wantsStream = input.stream === true;
  let body;
  try {
    body = isChat ? chatToResponses(input, sessionID) : normalizeResponsesBody(input, { sessionID });
  } catch (e) {
    return sendJson(res, 400, jsonError(e?.message || String(e), "invalid_request_error"));
  }
  const model = body.model;
  const reqId = ++runtime.reqSeq;
  ensureAccountsFresh();
  await syncOpenCodeIdentities();
  if (!accounts.size) {
    const msg = `No Codex (ChatGPT) login found. Log in with Codex (creates ${path.join(CODEX_HOME, "auth.json")}) or set CODEX_PROXY_AUTH_FILES.`;
    return sendJson(res, 401, jsonError(msg, "authentication_error", "no_codex_account"));
  }

  runtime.active++;
  runtime.model = model;
  runtime.updated = Date.now();
  const streamKey = `${reqId}:${Date.now()}`;
  runtime.streams.set(streamKey, { reqId, sessionID, model, startedAt: Date.now() });
  let streamState = null;
  let clientClosed = false;
  let clientFinished = false;

  if (wantsStream) {
    try {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      res.flushHeaders?.();
    } catch {}
    streamState = {
      committed: false,
      keepalive: null,
      chatSink: isChat ? createChatStreamSink(res, model) : null,
    };
    streamState.keepalive = setInterval(() => {
      if (!streamState.committed && !res.writableEnded) {
        try { res.write(": keepalive\n\n"); } catch {}
      }
    }, KEEPALIVE_MS);
    streamState.keepalive.unref?.();
  }
  let activeAbort = null;
  const onClose = () => {
    if (!res.writableEnded) {
      clientClosed = true;
      try { activeAbort?.(); } catch {}
    }
  };
  res.on("close", onClose);

  // A 401 permits one recovery per identity per request. Concurrent requests
  // may already have replaced the rejected token before our next attempt.
  const rejectedTokens = new Map();
  const failedAuth = new Set();
  let tried = new Set();
  const deadline = Date.now() + RETRY_BUDGET_MS;
  let attempt = 0;
  let lastFailure = null;
  let success = null;

  try {
    while (!clientClosed && !res.writableEnded && attempt < MAX_ATTEMPTS && Date.now() < deadline) {
      const acc = selectAccount(sessionID, tried);
      if (!acc) {
        const retryableLeft = hasRetryableAccount(failedAuth);
        if (retryableLeft && lastFailure && lastFailure.retryable && !lastFailure.terminal && tried.size > 0) {
          tried = new Set(failedAuth);
          const delay = backoffDelay(attempt);
          if (Date.now() + delay >= deadline) break;
          await sleep(delay, () => clientClosed || res.writableEnded);
          continue;
        }
        break;
      }
      attempt++;
      runtime.attempts++;
      if (attempt > 1) runtime.retries++;

      const forceRefresh = rejectedTokens.has(acc.id) && rejectedTokens.get(acc.id) === acc.accessToken;
      let token;
      try {
        token = await getFreshToken(acc, { force: forceRefresh });
      } catch (e) {
        lastFailure = { ok: false, status: 401, code: e?.code || "refresh_failed", message: e?.message || String(e), type: "authentication_error", needsLogin: e?.fatal === true, retryable: !e?.fatal };
        if (e?.fatal) acc.needsLogin = true;
        else tried.add(acc.id);
        pushRecentError({ kind: "refresh", account: acc.label, code: lastFailure.code, status: lastFailure.status, detail: lastFailure.message.slice(0, 200) });
        log(`req ${reqId} attempt ${attempt}: refresh failed for ${acc.label}: ${lastFailure.message}`);
        if (!e?.fatal) await sleep(backoffDelay(attempt), () => clientClosed || res.writableEnded);
        if (lastFailure.needsLogin) tried.add(acc.id);
        continue;
      }
      if (clientClosed) break;

      log(`req ${reqId} attempt ${attempt}: model=${model} account=${acc.label} stream=${wantsStream}${isChat ? " chat" : ""}`);
      activeAbort = null;
      // Recheck the plan and deadline on each retry, including account switches.
      const attemptBody = body.service_tier == null && useFastMode(model, acc)
        ? { ...body, service_tier: "priority" } : body;
      const result = await runUpstreamAttempt({
        res, acc, token, body: attemptBody, sessionID, model, wantsStream, chatKind: isChat, streamState, reqId,
        registerAbort: (fn) => { activeAbort = fn; },
      });
      activeAbort = null;
      if (result.ok) {
        success = result;
        const u = result.usage || normalizeUsage(null);
        recordUsage({
          reqId, session: sessionID, model, requestedModel: input.model || model,
          account: acc.id, accountLabel: acc.label,
          input: u.input, output: u.output, reasoning: u.reasoning, cached: u.cached, cacheWrite: u.cacheWrite, total: u.total,
          ms: result.ms, ttftMs: result.ttftMs, attempts: attempt, stream: wantsStream, kind: isChat ? "chat" : "responses",
        });
        acc.lastUsedAt = Date.now();
        // A concurrent request may have put this account on cooldown.
        if (!(acc.cooldownUntil > Date.now())) {
          acc.cooldownUntil = 0;
          acc.cooldownReason = null;
        }
        touchSession(sessionID, acc.id, model);
        runtime.updated = Date.now();
        // Quota headers on a successful response may have just hit 100%.
        maybeRotateActiveFromQuota("quota").catch(() => {});
        if (!wantsStream) {
          const out = isChat ? chatCompletionFromResponse(result.response, model) : result.response;
          sendJson(res, 200, out);
        }
        clientFinished = true;
        log(`req ${reqId} done: model=${model} account=${acc.label} in=${u.input} out=${u.output} cached=${u.cached} ms=${result.ms} attempts=${attempt}`);
        break;
      }

      // Failure handling
      lastFailure = { ...result };
      pushRecentError({
        kind: result.committed ? "post_commit" : "upstream",
        status: result.status ?? null, account: acc.label, model, sessionID,
        code: result.code || null, detail: String(result.message || result.bodyText || "").slice(0, 200),
      });
      log(`req ${reqId} attempt ${attempt} failed: account=${acc.label} status=${result.status ?? "-"} code=${result.code || "-"} msg=${String(result.message || "").slice(0, 180)}`);

      if (result.rateLimited || isUsageLimitResult(result)) {
        // Usage-limit / 429: cool the account (when a reset time is known) and, if
        // it was the active account, switch active to the next account with quota.
        if (isQuotaLimitError(result)) markQuotaReached(acc, result.code || "usage_limit_reached", result);
        if (result.cooldownUntil) {
          acc.cooldownUntil = Math.max(acc.cooldownUntil || 0, result.cooldownUntil);
          acc.cooldownReason = result.code || "usage_limit_reached";
        }
        tried.add(acc.id);
        log(`req ${reqId}: account ${acc.label} cooling until ${acc.cooldownUntil ? new Date(acc.cooldownUntil).toISOString() : "?"} (${acc.cooldownReason})`);
        const currentActive = visibleAccountFor(activeAccount.id) || visibleAccounts()[0];
        if (currentActive && currentActive.id === acc.id) {
          const sw = await rotateActiveAccount("usage_limit", { sessionID, expectedId: acc.id });
          if (sw.ok) {
            log(`req ${reqId}: auto-switched active account to ${sw.label} (${sw.active})`);
            // A transient throttle without a reset must not inherit the plan's
            // entire 5-hour or weekly window.
            if (!(acc.cooldownUntil > Date.now())) {
              acc.cooldownUntil = Date.now() + 5 * 60_000;
              acc.cooldownReason = result.code || "rate_limit_exceeded";
            }
          }
        }
        if (result.delivered || result.committed) { clientFinished = true; break; }
        continue;
      }
      if (clientFinished && result.delivered) { tried.add(acc.id); break; }
      if (result.unauthorized) {
        if (!rejectedTokens.has(acc.id)) {
          rejectedTokens.set(acc.id, token);
          log(`req ${reqId}: 401 for ${acc.label} — forcing token refresh and retrying`);
          continue;
        }
        failedAuth.add(acc.id);
        tried.add(acc.id);
        continue;
      }
      if (result.terminal && !result.retryable) {
        if (!result.delivered) {
          const status = result.status >= 400 && result.status < 600 ? result.status : 400;
          if (wantsStream) {
            if (streamState?.keepalive) { clearInterval(streamState.keepalive); streamState.keepalive = null; }
            if (isChat) { streamState.chatSink.onError(result.message, result.code); streamState.chatSink.onDone(); try { res.end(); } catch {} }
            else { const payload = { type: "error", code: result.code || "invalid_request_error", message: result.message || "invalid request", param: null, sequence_number: 0 }; try { res.write(`event: error\ndata: ${JSON.stringify(payload)}\n\n`); res.end(); } catch {} }
          } else {
            let obj;
            const parsed = result.bodyText && safeParseJson(result.bodyText);
            if (parsed && (parsed.error || parsed.detail)) obj = parsed.error ? parsed : openaiError(typeof parsed.detail === "string" ? parsed.detail : parsed.detail?.message || result.message, "invalid_request_error", result.code);
            else obj = openaiError(result.message || `upstream HTTP ${status}`, result.type || "invalid_request_error", result.code);
            sendJson(res, status, obj);
          }
          clientFinished = true;
        }
        tried.add(acc.id);
        break;
      }
      // transient / post-commit failure: cannot retry after commit
      if (result.committed) { clientFinished = true; tried.add(acc.id); break; }
      tried.add(acc.id);
      const delay = backoffDelay(attempt);
      if (Date.now() + delay >= deadline) break;
      // If other accounts exist, try them quickly; only sleep when coming back around.
      if (selectAccount(sessionID, tried)) continue;
      await sleep(delay, () => clientClosed || res.writableEnded);
      tried = new Set(failedAuth);
    }

    if (success) return;

    // Exhausted retries / accounts: surface the last real failure.
    if (clientFinished || res.writableEnded) return;
    if (streamState?.keepalive) { clearInterval(streamState.keepalive); streamState.keepalive = null; }
    const f = lastFailure || { status: 503, code: "no_account", message: "no usable Codex account available", type: "upstream_error" };
    log(`req ${reqId} giving up after ${attempt} attempt(s): ${f.code || ""} ${String(f.message || "").slice(0, 200)}`);
    if (wantsStream) {
      if (isChat) {
        streamState.chatSink.onError(f.message || "codex-proxy failed", f.code || "proxy_error");
        streamState.chatSink.onDone();
        try { res.end(); } catch {}
      } else {
        let message = f.message || "codex-proxy failed";
        let code = f.code || "proxy_error";
        if (f.rateLimited) {
          // include the reset time if known
          code = f.code || "usage_limit_reached";
          if (f.cooldownUntil) message = `${message} (resets at ${new Date(f.cooldownUntil).toISOString()})`;
        }
        const payload = { type: "error", code, message, param: null, sequence_number: 0 };
        try { res.write(`event: error\ndata: ${JSON.stringify(payload)}\n\n`); res.end(); } catch {}
      }
    } else {
      const status = Number.isFinite(f.status) || (f.status >= 400 && f.status < 600) ? (f.status || 502) : 502;
      let obj = null;
      if (f.bodyText) { const parsed = safeParseJson(f.bodyText); if (parsed && (parsed.error || parsed.detail)) obj = parsed.error ? parsed : openaiError(typeof parsed.detail === "string" ? parsed.detail : parsed.detail?.message || f.message, "invalid_request_error", f.code); }
      if (!obj) obj = openaiError(f.message || "codex-proxy failed", f.type || (f.rateLimited ? "rate_limit_error" : "upstream_error"), f.code || null);
      sendJson(res, status >= 400 && status < 600 ? status : 502, obj);
    }
  } catch (e) {
    log(`req ${reqId} handler crash: ${e?.stack || e}`);
    try {
      if (streamState?.keepalive) { clearInterval(streamState.keepalive); streamState.keepalive = null; }
      if (wantsStream && !res.writableEnded) {
        if (isChat) { streamState.chatSink.onError(String(e?.message || e), "proxy_error"); streamState.chatSink.onDone(); res.end(); }
        else { res.write(`event: error\ndata: ${JSON.stringify({ type: "error", code: "proxy_error", message: String(e?.message || e), param: null, sequence_number: 0 })}\n\n`); res.end(); }
      } else if (!res.headersSent) sendJson(res, 502, jsonError(String(e?.message || e), "proxy_error"));
    } catch {}
  } finally {
    if (streamState?.keepalive) { clearInterval(streamState.keepalive); streamState.keepalive = null; }
    runtime.streams.delete(streamKey);
    runtime.active = Math.max(0, runtime.active - 1);
    runtime.updated = Date.now();
    try { res.removeListener("close", onClose); } catch {}
    try { if (!res.writableEnded) res.end(); } catch {}
  }
}

function backoffDelay(attempt) {
  const table = [300, 600, 1200, 2000, 3000, 5000, 8000];
  return table[Math.min(table.length - 1, Math.max(0, attempt - 1))] || 3000;
}

async function handleRequest(req, res) {
  const url = routeUrl(req);
  if (!url) return sendJson(res, 400, jsonError("bad request url", "invalid_request_error"));
  const method = (req.method || "GET").toUpperCase();
  const p = url.pathname.replace(/\/+$/, "") || "/";

  if (method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "content-type,authorization,x-opencode-session-id",
    });
    return res.end();
  }
  if (method === "GET" && (p === "/health" || p === "/healthz")) return sendJson(res, 200, { ok: true, service: "codex-proxy", version: VERSION });
  if (method === "GET" && ["/status", "/accounts", "/keys", "/usage", "/usage/series"].includes(p)) await refreshNativeUsage();
  if (method === "GET" && p === "/status") { await syncOpenCodeIdentities(); await refreshAllQuotas(); return sendJson(res, 200, statusReport()); }
  if (method === "GET" && p === "/cookie") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(cookiePageHtml(url.searchParams.get("account") || ""));
  }
  if (method === "POST" && p === "/cookie") {
    let j = {};
    try { j = JSON.parse((await readBody(req, 1024 * 1024)) || "{}"); } catch { return sendJson(res, 400, jsonError("invalid JSON body", "invalid_request_error")); }
    return sendJson(res, 200, await setBrowserCookie(String(j.account || j.id || ""), j.cookie ?? j, j.usage, j.token));
  }
  if (method === "GET" && (p === "/accounts" || p === "/keys")) {
    ensureAccountsFresh();
    await syncOpenCodeIdentities();
    await refreshAllQuotas();
    const list = visibleAccounts().map(accountSummary);
    return sendJson(res, 200, {
      accounts: list,
      pins: [...pins].map(([sid, pin]) => ({ session: sid, account: (visibleAccountFor(pin.account) || { id: pin.account }).id, ts: pin.ts })),
      identitiesDir: IDENTITIES_DIR,
      counts: { total: list.length, cached: list.filter((a) => a.cached).length, primary: list.filter((a) => a.primary).length, opencode: list.filter((a) => a.opencode).length },
    });
  }
  if (method === "GET" && p === "/usage") return sendJson(res, 200, usageReport());
  if (method === "GET" && p === "/usage/series") {
    const win = url.searchParams.get("window") || "24h";
    const bucket = Number(url.searchParams.get("bucket")) || 0;
    const bins = Number(url.searchParams.get("bins")) || 0;
    if (bins > 0) {
      const report = panelSeriesReport(win, bins);
      if (!report) return sendJson(res, 400, jsonError(`unknown series window ${win}`, "invalid_request_error"));
      return sendJson(res, 200, report);
    }
    return sendJson(res, 200, seriesReport(win, bucket));
  }
  if (method === "POST" && p === "/switch") {
    let j = {};
    try { j = JSON.parse((await readBody(req, 1024 * 1024)) || "{}"); } catch { return sendJson(res, 400, jsonError("invalid JSON body", "invalid_request_error")); }
    const id = typeof j.account === "string" ? j.account : typeof j.id === "string" ? j.id : typeof j.switch === "string" ? j.switch : "";
    return sendJson(res, 200, id && id !== "next" ? await setActiveAccount(id) : await rotateActiveAccount("api"));
  }
  if (method === "POST" && (p === "/accounts" || p === "/keys")) {
    let j = {};
    try { j = JSON.parse((await readBody(req, 1024 * 1024)) || "{}"); } catch { return sendJson(res, 400, jsonError("invalid JSON body", "invalid_request_error")); }
    ensureAccountsFresh();
    if (j.login === true) return sendJson(res, 200, await addAccount());
    if (j.codexLogin === true || j.quotaLogin === true || typeof j.codexLogin === "string") {
      // Explicitly start the emulated Codex OAuth (full Codex permissions, no
      // Codex install needed) — also used to refresh plan quota right away.
      const target = typeof j.codexLogin === "string" ? j.codexLogin : (typeof j.account === "string" ? j.account : typeof j.id === "string" ? j.id : "");
      return sendJson(res, 200, await codexLoginFor(target, { client: j.client }));
    }
    if (typeof j.logout === "string") return sendJson(res, 200, await logoutAccount(j.logout));
    if (typeof j.exhaust === "string" || typeof j.markReached === "string") {
      const id = typeof j.exhaust === "string" ? j.exhaust : j.markReached;
      ensureAccountsFresh();
      await syncOpenCodeIdentities({ force: true });
      const target = visibleAccounts().find((a) => a.id === id || a.label === id || a.email === id) || accounts.get(id);
      if (!target) return sendJson(res, 404, jsonError(`account ${id} not found`, "invalid_request_error"));
      markQuotaReached(target, "manual_exhaust");
      if (activeAccount.id === target.id) await rotateActiveAccount("manual_exhaust");
      scheduleStateSave();
      return sendJson(res, 200, { ok: true, exhausted: target.id, label: target.label, cooldownUntil: target.cooldownUntil });
    }
    if (typeof j.setActive === "string") return sendJson(res, 200, await setActiveAccount(j.setActive));
    if (typeof j.active === "string") return sendJson(res, 200, await setActiveAccount(j.active));
    if (typeof j.switch === "string") return sendJson(res, 200, j.switch === "next" ? await rotateActiveAccount("api") : await setActiveAccount(j.switch));
    if (j.switch === true || j.next === true) return sendJson(res, 200, await rotateActiveAccount("api"));
    if (j.reload === true) {
      // Reload newer cached windows alongside credentials, without replacing
      // live session pins or changing the active account.
      loadSavedQuotas(readStateFile()?.quotas);
      ensureAccountsFresh({ force: true });
      await syncOpenCodeIdentities({ force: true });
      return sendJson(res, 200, { ok: true, accounts: visibleAccounts().map(accountSummary) });
    }
    // Cache every currently loaded identity into the managed identities directory, so
    // logging into another ChatGPT account in Codex later never drops this one.
    if (j.capture === true) {
      const cached = [];
      for (const acc of accounts.values()) {
        if (acc.format === "opencode" || isManagedIdentityFile(acc.file)) continue;
        const target = cacheIdentity(acc);
        if (target) cached.push({ id: acc.id, label: acc.label, file: path.basename(target) });
      }
      ensureAccountsFresh({ force: true });
      return sendJson(res, 200, { ok: true, cached, accounts: visibleAccounts().map(accountSummary) });
    }
    // Import one or more Codex auth files (e.g. copies of ~/.codex/auth.json from other
    // PCs / Codex homes) into the managed identities directory.
    if (j.import !== undefined) {
      const files = Array.isArray(j.import) ? j.import : [j.import];
      const results = files.map((f) => importIdentityFile(f));
      ensureAccountsFresh({ force: true });
      return sendJson(res, 200, { ok: results.every((r) => r.ok), results, accounts: visibleAccounts().map(accountSummary) });
    }
    // Remove a cached identity (never the live ~/.codex/auth.json or an external file).
    if (typeof j.remove === "string") {
      const acc = [...accounts.values()].find((a) => a.id === j.remove || a.label === j.remove);
      if (!acc) return sendJson(res, 404, jsonError(`account ${j.remove} not found`, "invalid_request_error"));
      if (!isManagedIdentityFile(acc.file)) return sendJson(res, 400, jsonError("only cached identities can be removed; delete the original auth file instead", "invalid_request_error"));
      try { fs.unlinkSync(acc.file); } catch {}
      accounts.delete(acc.id);
      for (const [sid, p] of [...pins]) if (p.account === acc.id) pins.delete(sid);
      saveStateNow();
      ensureAccountsFresh({ force: true });
      return sendJson(res, 200, { ok: true, removed: acc.id, accounts: visibleAccounts().map(accountSummary) });
    }
    if (j.refresh === true) {
      const results = [];
      for (const acc of accounts.values()) {
        if (acc.needsLogin) { results.push({ account: acc.id, ok: false, error: acc.needsLoginReason }); continue; }
        try { await getFreshToken(acc, { force: true }); results.push({ account: acc.id, ok: true, expiresAt: acc.expiresAt }); }
        catch (e) { results.push({ account: acc.id, ok: false, error: e?.message || String(e) }); }
      }
      return sendJson(res, 200, { ok: results.every((r) => r.ok), results });
    }
    if (j.pin && typeof j.pin === "object" && typeof j.pin.session === "string" && typeof j.pin.account === "string") {
      const target = visibleAccounts().find((a) => a.id === j.pin.account || a.label === j.pin.account || a.email === j.pin.account) || [...accounts.values()].find((a) => a.id === j.pin.account || a.label === j.pin.account || a.email === j.pin.account);
      if (!target) return sendJson(res, 404, jsonError(`account ${j.pin.account} not found`, "invalid_request_error"));
      setPin(j.pin.session, target.id);
      saveStateNow();
      return sendJson(res, 200, { ok: true, session: j.pin.session, account: target.id });
    }
    if (typeof j.unpin === "string") {
      pins.delete(j.unpin);
      saveStateNow();
      return sendJson(res, 200, { ok: true, unpinned: j.unpin });
    }
    return sendJson(res, 400, jsonError("unknown accounts operation", "invalid_request_error"));
  }
  if (method === "GET" && (p === "/v1/models" || p === "/models")) {
    const models = (await refreshCatalog().catch(() => null)) || catalogModelsSync();
    const now = Math.floor(Date.now() / 1000);
    const data = models.map((m) => ({
      id: m.slug,
      object: "model",
      created: 0,
      owned_by: "codex",
      name: m.display_name || m.slug,
      context_window: m.context_window || null,
      default_reasoning_level: m.default_reasoning_level || null,
      supported_reasoning_levels: (m.supported_reasoning_levels || []).map((x) => (typeof x === "string" ? x : x?.effort)).filter(Boolean),
      visibility: m.visibility || "list",
    }));
    return sendJson(res, 200, { object: "list", data, created: now });
  }
  if (method === "GET" && p.startsWith("/v1/models/")) {
    const id = decodeURIComponent(p.slice("/v1/models/".length));
    const models = (await refreshCatalog().catch(() => null)) || catalogModelsSync();
    const m = models.find((x) => x.slug === id || x.slug === id.replace(/^codex\//, ""));
    if (!m) return sendJson(res, 404, jsonError(`model ${id} not found`, "invalid_request_error", "model_not_found"));
    return sendJson(res, 200, { id: m.slug, object: "model", created: 0, owned_by: "codex" });
  }
  if (method === "POST" && (p === "/v1/responses" || p === "/responses")) {
    let raw = "";
    try { raw = await readBody(req); } catch (e) { return sendJson(res, 413, jsonError(e?.message || "body too large", "invalid_request_error")); }
    return handleResponses(req, res, raw, "responses");
  }
  if (method === "POST" && (p === "/v1/chat/completions" || p === "/chat/completions")) {
    let raw = "";
    try { raw = await readBody(req); } catch (e) { return sendJson(res, 413, jsonError(e?.message || "body too large", "invalid_request_error")); }
    return handleResponses(req, res, raw, "chat");
  }
  if (method === "POST" && p === "/v1/responses/compact") {
    // Compaction is performed by OpenCode itself through /v1/responses; no native compact call needed.
    return sendJson(res, 404, jsonError("native /responses/compact is not supported by codex-proxy; use /v1/responses", "invalid_request_error", "unsupported_endpoint"));
  }
  return sendJson(res, 404, jsonError(`unknown route ${method} ${p}`, "invalid_request_error", "not_found"));
}

// ---------------------------------------------------------------------------
// Server lifecycle (coralbricks-proxy pattern: hot-reload guard, EADDRINUSE retry,
// crash-proofing, standalone mode)
// ---------------------------------------------------------------------------

const CODE_STAMP = (() => {
  try { return stampOf(fileURLToPath(import.meta.url)); } catch { return ""; }
})();

async function startServer(port, mode = "plugin") {
  // OpenCode V2 calls setup() once per loaded location. Reuse the already-listening
  // server when this module's code has not changed instead of closing and rebinding
  // the port on every new location (which also caused EADDRINUSE retry noise).
  const existingServer = globalThis.__codexProxyServer;
  if (existingServer && existingServer.listening && existingServer.__codexStamp === CODE_STAMP && existingServer.__codexPort === port) {
    if (mode === "plugin") log(`reusing running proxy on http://${LISTEN_HOST}:${port}`);
    return existingServer;
  }
  const server = createServer();
  server.__codexStamp = CODE_STAMP;
  server.__codexPort = port;
  server.on("request", (req, res) => {
    handleRequest(req, res).catch((err) => {
      log(`handler crash: ${err?.stack || err}`);
      try {
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(jsonError(String(err?.message || err), "proxy_error")));
      } catch {}
    });
  });
  server.on("checkContinue", (req, res) => {
    try { res.writeContinue(); } catch {}
    handleRequest(req, res).catch(() => {});
  });
  server.on("clientError", (err, socket) => {
    try { socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); } catch {}
  });

  let listenRetryTimer = null;
  let shuttingDown = false;
  const scheduleListenRetry = () => {
    if (shuttingDown || listenRetryTimer) return;
    listenRetryTimer = setTimeout(() => {
      listenRetryTimer = null;
      if (!shuttingDown) listen();
    }, 5000);
    listenRetryTimer.unref?.();
  };
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (listenRetryTimer) { clearTimeout(listenRetryTimer); listenRetryTimer = null; }
    try { server.closeAllConnections?.(); } catch {}
    try { server.close(() => {}); } catch {}
  };
  server.__codexShutdown = shutdown;

  try {
    const prev = globalThis.__codexProxyServer;
    globalThis.__codexProxyServer = null;
    if (prev) {
      try { prev.__codexShutdown?.(); } catch {}
      try { prev.closeAllConnections?.(); } catch {}
      await new Promise((resolve) => { try { prev.close(resolve); } catch { resolve(); } });
    }
  } catch {}
  globalThis.__codexProxyServer = server;

  const listen = () => {
    if (shuttingDown) return;
    server.listen(port, LISTEN_HOST, () => {
      if (listenRetryTimer) { clearTimeout(listenRetryTimer); listenRetryTimer = null; }
      log(`listening (${mode}) on http://${LISTEN_HOST}:${port} -> ${UPSTREAM_BASE}`);
    });
  };
  server.on("error", (err) => {
    if (shuttingDown) return;
    if (err && err.code === "EADDRINUSE") {
      log(`port ${port} busy — retrying every 5s (another codex-proxy instance may be serving; takeover on release)`);
      scheduleListenRetry();
    } else {
      log(`server error: ${err?.stack || err}`);
    }
  });
  listen();

  if (!globalThis.__codexProxyCrashGuards && mode === "plugin") {
    globalThis.__codexProxyCrashGuards = true;
    process.on("unhandledRejection", (reason) => {
      try { log(`swallowed unhandledRejection: ${(reason && (reason.stack || reason.message)) || reason}`); } catch {}
    });
    process.on("uncaughtException", (err) => {
      try { log(`swallowed uncaughtException: ${(err && (err.stack || err.message)) || err}`); } catch {}
    });
  }
  return server;
}

// ---------------------------------------------------------------------------
// OpenCode V2 provider registration
// ---------------------------------------------------------------------------

async function registerProvider(ctx, port) {
  if (String(process.env.CODEX_PROXY_NO_REGISTER || "") === "1") return false;
  if (!ctx?.provider?.transform) return false;
  let mod;
  try {
    mod = await import("@opencode/plugin");
  } catch (e) {
    log(`@opencode/plugin import failed (provider not auto-registered): ${e?.message || e}`);
    return false;
  }
  const Model = mod.Model || mod.default?.Model;
  const Provider = mod.Provider || mod.default?.Provider;
  if (!Model?.Info?.default || !Provider?.Info?.empty) {
    log("provider auto-registration unavailable (Model/Provider helpers missing)");
    return false;
  }
  const models = catalogModelsSync();
  if (!models.length) return false;
  const providerID = PROVIDER_ID;
  const baseURL = `http://127.0.0.1:${port}/v1`;
  const providerInfo = {
    ...Provider.Info.empty(providerID),
    name: "Codex (ChatGPT)",
    activation: "enabled",
    package: RESPONSES_PACKAGE,
    settings: {
      baseURL,
      apiKey: "codex-proxy-local",
      timeout: 1800000,
      headerTimeout: 600000,
      chunkTimeout: 600000,
    },
  };
  const allSlugs = models.map((raw) => String(raw?.slug || "")).filter(Boolean);
  const modelInfos = models.map((raw) => {
    const info = modelDisplayInfo(raw);
    const m = Model.Info.default(providerID, Model.ID.make(info.slug));
    m.name = info.name;
    m.family = "gpt";
    m.capabilities = { tools: true, input: info.input, output: ["text"] };
    m.limit = { context: info.context, output: info.output };
    m.cost = opencodeCostFor(info.slug);
    m.status = "active";
    m.enabled = !isDefaultDisabledModel(info.slug, allSlugs, info.name);
    m.variants = opencodeVariantsFor(info.efforts);
    const defaultVariant = opencodeDefaultVariant(info.defaultEffort, m.variants);
    if (defaultVariant) {
      m.experimental = { ...(m.experimental || {}), defaultVariant };
    }
    return m;
  });
  try {
    await ctx.provider.transform((editor) => {
      const existing = editor.get(providerID);
      if (existing) {
        editor.update(providerID, (p) => {
          p.name = providerInfo.name;
          p.activation = "enabled";
          p.package = RESPONSES_PACKAGE;
          p.settings = { ...(p.settings || {}), ...providerInfo.settings };
        });
        editor.models.set(providerID, modelInfos);
      } else {
        editor.add({ info: providerInfo, models: modelInfos });
      }
    });
    log(`registered OpenCode provider "${providerID}" with ${modelInfos.length} model(s) at ${baseURL}`);
    return true;
  } catch (e) {
    log(`provider registration failed: ${e?.stack || e}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Plugin export (RPC + setup) and standalone entry
// ---------------------------------------------------------------------------

const rpcSchema = { type: "object", additionalProperties: true };

export const CodexRpc = {
  id: "codex.panel",
  events: {},
  methods: {
    status: { input: rpcSchema, output: rpcSchema },
    usage: { input: rpcSchema, output: rpcSchema },
    series: { input: rpcSchema, output: rpcSchema },
    accounts: { input: rpcSchema, output: rpcSchema },
    addAccount: { input: rpcSchema, output: rpcSchema },
    codexLogin: { input: rpcSchema, output: rpcSchema },
    logoutAccount: { input: rpcSchema, output: rpcSchema },
    setActiveAccount: { input: rpcSchema, output: rpcSchema },
    setFastMode: { input: rpcSchema, output: rpcSchema },
    openCookiePage: { input: rpcSchema, output: rpcSchema },
    switchAccount: { input: rpcSchema, output: rpcSchema },
  },
};

export default {
  id: "codex-proxy",
  async setup(ctx) {
    const port = Number(process.env.CODEX_PROXY_PORT) || PORT_DEFAULT;
    globalThis.__codexProxyPluginCtx = ctx;
    const jsonSafe = (value) => JSON.parse(JSON.stringify(value));
    try {
      if (ctx?.rpc?.register) {
        await ctx.rpc.register(CodexRpc, {
          status: async () => {
            await refreshNativeUsage();
            await syncOpenCodeIdentities();
            await refreshAllQuotas();
            return jsonSafe(statusReport());
          },
          usage: async () => {
            await refreshNativeUsage();
            return jsonSafe(usageReport());
          },
          series: async (input) => {
            await refreshNativeUsage();
            const report = panelSeriesReport(input?.window, input?.bins);
            return report ? jsonSafe(report) : {};
          },
          accounts: async () => {
            await refreshNativeUsage();
            ensureAccountsFresh();
            await syncOpenCodeIdentities();
            await refreshAllQuotas();
            return jsonSafe({ accounts: visibleAccounts().map(accountSummary), pins: [...pins].map(([sid, p]) => ({ session: sid, account: (visibleAccountFor(p.account) || { id: p.account }).id, ts: p.ts })) });
          },
          addAccount: async () => jsonSafe(await addAccount()),
          codexLogin: async (input) => jsonSafe(await codexLoginFor(input?.account || input?.id || "", { client: input?.client })),
          logoutAccount: async (input) => jsonSafe(await logoutAccount(input?.account || input?.id || "")),
          setActiveAccount: async (input) => jsonSafe(await setActiveAccount(input?.account || input?.id || "")),
          setFastMode: async (input) => setFastMode(input?.enabled, input?.allowExtraUsage),
          openCookiePage: async (input) => jsonSafe(await openCookiePage(input?.account || input?.id || "")),
          switchAccount: async (input) => {
            const id = input?.account || input?.id || (typeof input?.switch === "string" ? input.switch : "");
            return jsonSafe(id && id !== "next" ? await setActiveAccount(id) : await rotateActiveAccount("rpc"));
          },
        });
      }
    } catch (e) { log(`could not register the RPC surface: ${e?.stack || e}`); }

    loadState();
    loadUsage();
    refreshNativeUsage();
    ensureAccountsFresh({ force: true });
    for (const acc of accounts.values()) restorePlanCooldown(acc, Date.now());
    const disposeBalanced = await installBalanced(ctx).catch(e => {
      log(`Balanced variant registration failed: ${e?.message || e}`);
    });
    const fastHook = await installNativeFastMode(ctx).catch((e) => {
      log(`native OpenAI Fast mode hook registration failed: ${e?.message || e}`);
    });
    const disposeLimits = await installNativeLimitHooks(ctx).catch((e) => {
      log(`native OpenAI retry hook registration failed: ${e?.message || e}`);
    });
    syncOpenCodeIdentities({ force: true }).catch((e) => log(`opencode identity sync failed: ${e?.message || e}`));
    startServer(port, "plugin").catch((e) => log(`startServer failed: ${e?.stack || e}`));
    // Replace the previous module's poller on hot reload, or it can still
    // overwrite the shared quota cache using the old merge rules.
    if (!globalThis.__codexProxyQuotaTimer || globalThis.__codexProxyQuotaStamp !== CODE_STAMP) {
      clearInterval(globalThis.__codexProxyQuotaTimer);
      globalThis.__codexProxyQuotaStamp = CODE_STAMP;
      globalThis.__codexProxyQuotaTimer = setInterval(() => {
        expireFastMode();
        refreshAllQuotas().catch((e) => log(`periodic quota refresh failed: ${e?.message || e}`));
      }, 30_000);
      globalThis.__codexProxyQuotaTimer.unref?.();
    }
    refreshCatalog().then(() => registerProvider(ctx, port)).catch((e) => log(`catalog/register failed: ${e?.stack || e}`));
    // Do NOT shut down the shared HTTP server here: OpenCode V2 calls setup() per
    // location, so a location unload/reload disposing its plugin instance must not
    // tear down the proxy still used by other locations. The server lives on
    // globalThis and is replaced only by startServer() on an explicit code change.
    return async () => {
      saveStateNow();
      await Promise.all([disposeLimits?.(), fastHook?.dispose(), disposeBalanced?.()]);
    };
  },
};

export const __test = {
  normalizeResponsesBody,
  chatToResponses,
  chatCompletionFromResponse,
  responseOutputText,
  responseToolCalls,
  createSseParser,
  extractInBandError,
  classifyHttpFailure,
  normalizeUsage,
  chatUsageFromResponses,
  estimateCost,
  opencodeCostFor,
  isDefaultDisabledModel,
  quotaExhausted,
  chatgptAccountIdFromToken,
  accountConfirmed,
  scheduleUsageRetry,
  describeUsageError,
  sanitizeBrowserCookie,
  pastedBearer,
  parseEntitlement,
  browserFeedScript,
  PRICING,
  stableUuid,
  parseAccountFile,
  findCodexBinary,
  startCodexLogin,
  modelDisplayInfo,
  opencodeEffortFor,
  opencodeVariantsFor,
  opencodeDefaultVariant,
  OPENCODE_REASONING_EFFORTS,
  normalizeCatalogModels,
  usageReport,
  seriesReport,
  panelSeriesReport,
  statusReport,
  finalizeAgg,
};

const isMain = (() => {
  try { if (import.meta.main) return true; } catch {}
  try { return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
})();

if (isMain) {
  loadState();
  loadUsage();
  ensureAccountsFresh({ force: true });
  startServer(Number(process.env.CODEX_PROXY_PORT) || PORT_DEFAULT, "standalone").catch((e) => { log(`startServer failed: ${e?.stack || e}`); process.exitCode = 1; });
  refreshCatalog().catch(() => {});
}
