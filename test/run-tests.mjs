// test/run-tests.mjs — unit + integration tests for codex-proxy.
// Run with: node test/run-tests.mjs   (or: npm test)
//
// Integration tests spawn `node index.js` in standalone mode against a local mock
// Codex upstream + mock OAuth token endpoint, with an isolated HOME/CODEX_HOME and
// temp state files. They never touch the real ~/.codex/auth.json or the network.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import Module, { createRequire } from "node:module";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INDEX = path.join(ROOT, "index.js");
const plugin = await import("file:///" + INDEX.replace(/\\/g, "/").replace(/ /g, "%20"));
const T = plugin.__test;

let passed = 0;
let failed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    failures.push({ name, error: e });
    console.log(`FAIL ${name}\n     ${String(e?.stack || e).split("\n").slice(0, 8).join("\n     ")}`);
  }
}

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fakeJwt(claims) {
  return `${b64url({ alg: "none", typ: "JWT" })}.${b64url(claims)}.sig`;
}

function codexAuthFile({ email, accountId, accessToken, refreshToken, expiresInSec = 3600, plan = "plus", format = "codex" }) {
  const exp = Math.floor(Date.now() / 1000) + expiresInSec;
  const idToken = fakeJwt({
    email,
    "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: plan, chatgpt_user_id: `user-${accountId}` },
    exp: exp - 10,
  });
  const at = accessToken || fakeJwt({ email, "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: plan }, exp });
  const rt = refreshToken || `refresh-${accountId}`;
  if (format === "cli-proxy") {
    return {
      type: "codex",
      email,
      id_token: idToken,
      access_token: at,
      refresh_token: rt,
      account_id: accountId,
      last_refresh: new Date().toISOString(),
      expired: new Date(exp * 1000).toISOString(),
      plan_type: plan,
    };
  }
  if (format === "cli-proxy-expired") {
    return {
      type: "codex",
      email,
      id_token: idToken,
      access_token: at,
      refresh_token: rt,
      account_id: accountId,
      last_refresh: new Date().toISOString(),
      expired: new Date(Date.now() - 60000).toISOString(),
      plan_type: plan,
    };
  }
  return {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: { id_token: idToken, access_token: at, refresh_token: rt, account_id: accountId },
    last_refresh: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

await test("normalizeResponsesBody: Codex dialect normalisation", () => {
  const b = T.normalizeResponsesBody({
    model: "codex/gpt-5.6-luna",
    input: "hello",
    temperature: 0.5,
    top_p: 0.9,
    max_tokens: 5,
    previous_response_id: "resp_old",
    truncation: "auto",
    user: "u",
    parallel_tool_calls: false,
    include: ["reasoning.encrypted_content", "web_search_call.results", "bogus"],
    service_tier: "PRIORITY",
    store: true,
    instructions: null,
  }, { sessionID: "ses_test" });
  assert.equal(b.model, "gpt-5.6-luna");
  assert.deepEqual(b.input, [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }]);
  assert.equal(b.stream, true);
  assert.equal(b.store, false);
  assert.equal(b.parallel_tool_calls, false);
  assert.deepEqual(b.include, ["reasoning.encrypted_content", "web_search_call.results"]);
  assert.equal(b.max_output_tokens, 16);
  assert.equal(b.temperature, undefined);
  assert.equal(b.top_p, undefined);
  assert.equal(b.max_tokens, undefined);
  assert.equal(b.previous_response_id, undefined);
  assert.equal(b.truncation, undefined);
  assert.equal(b.user, undefined);
  assert.equal(b.service_tier, "priority");
  assert.equal(b.instructions, "");
  assert.equal(b.prompt_cache_key, T.stableUuid("codex-proxy:session:ses_test"));
});

await test("normalizeResponsesBody: roles, item args, existing prompt_cache_key, output budget", () => {
  const b = T.normalizeResponsesBody({
    model: "gpt-5.6-sol",
    prompt_cache_key: "keep-me",
    max_output_tokens: 1000,
    input: [
      { type: "message", role: "system", content: [{ type: "input_text", text: "sys" }] },
      { type: "function_call", call_id: "call_1", name: "read", arguments: "" },
      { type: "function_call_output", call_id: "call_1", output: "x" },
    ],
  }, { sessionID: "ses_x" });
  assert.equal(b.prompt_cache_key, "keep-me");
  assert.equal(b.max_output_tokens, 1000);
  assert.equal(b.input[0].role, "developer");
  assert.equal(b.input[1].arguments, "{}");
  assert.throws(() => T.normalizeResponsesBody({ input: "x" }, {}));
});

await test("chatToResponses: messages, tools, tool_choice, reasoning, budget", () => {
  const out = T.chatToResponses({
    model: "gpt-5.6-luna",
    stream: true,
    reasoning_effort: "high",
    max_completion_tokens: 2048,
    messages: [
      { role: "system", content: "sys-a" },
      { role: "developer", content: "sys-b" },
      { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } }] },
      { role: "assistant", content: "calling" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_9", type: "function", function: { name: "read", arguments: "{\"path\":\"a\"}" } }] },
      { role: "tool", tool_call_id: "call_9", content: "file body" },
    ],
    tools: [{ type: "function", function: { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } }, strict: true } }],
    tool_choice: { type: "function", function: { name: "read" } },
    parallel_tool_calls: false,
    response_format: { type: "json_schema", json_schema: { name: "out", schema: { type: "object" }, strict: true } },
  }, "ses_chat");
  assert.equal(out.instructions, "sys-a\n\nsys-b");
  assert.deepEqual(out.reasoning, { effort: "high", summary: "auto" });
  assert.equal(out.max_output_tokens, 2048);
  assert.equal(out.stream, true);
  assert.equal(out.store, false);
  assert.deepEqual(out.tools, [{ type: "function", name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } }, strict: true }]);
  assert.deepEqual(out.tool_choice, { type: "function", name: "read" });
  assert.equal(out.parallel_tool_calls, false);
  assert.deepEqual(out.text.format, { type: "json_schema", name: "out", schema: { type: "object" }, strict: true });
  assert.equal(out.input.length, 4);
  assert.deepEqual(out.input[0], { type: "message", role: "user", content: [{ type: "input_text", text: "look" }, { type: "input_image", image_url: "data:image/png;base64,AAA" }] });
  assert.deepEqual(out.input[1], { type: "message", role: "assistant", content: [{ type: "output_text", text: "calling" }] });
  assert.deepEqual(out.input[2], { type: "function_call", call_id: "call_9", name: "read", arguments: "{\"path\":\"a\"}" });
  assert.deepEqual(out.input[3], { type: "function_call_output", call_id: "call_9", output: "file body" });
});

await test("chatCompletionFromResponse: text, tool calls, usage, finish reasons", () => {
  const resp = {
    id: "resp_1", created_at: 123, model: "gpt-5.6-luna", status: "completed",
    output: [
      { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "thinking" }] },
      { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "hi there" }] },
      { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: "{\"path\":\"x\"}" },
    ],
    usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14, input_tokens_details: { cached_tokens: 3 }, output_tokens_details: { reasoning_tokens: 2 } },
  };
  const c = T.chatCompletionFromResponse(resp, "gpt-5.6-luna");
  assert.equal(c.object, "chat.completion");
  assert.equal(c.choices[0].message.content, "hi there");
  assert.equal(c.choices[0].message.reasoning_content, "thinking");
  assert.deepEqual(c.choices[0].message.tool_calls, [{ id: "call_1", type: "function", function: { name: "read", arguments: "{\"path\":\"x\"}" } }]);
  assert.equal(c.choices[0].finish_reason, "tool_calls");
  assert.deepEqual(c.usage, { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens_details: { reasoning_tokens: 2 } });
  const incomplete = T.chatCompletionFromResponse({ ...resp, status: "incomplete", output: resp.output.slice(1, 2) }, "m");
  assert.equal(incomplete.choices[0].finish_reason, "length");
});

await test("createSseParser: split chunks, CRLF, multi-line data, comments", () => {
  const events = [];
  const p = T.createSseParser({ onEvent: (ev) => events.push(ev) });
  p.push(": keepalive\r\n\r\nevent: response.created\r\ndata: {\"type\":\"response.created\",");
  p.push("\"n\":1}\r\n\r\ndata: line1\ndata: line2\n\ndata: {\"type\":\"response.completed\"}\n");
  p.end();
  assert.equal(events.length, 3);
  assert.equal(events[0].json.type, "response.created");
  assert.equal(events[0].json.n, 1);
  assert.equal(events[1].json, null);
  assert.equal(events[2].json.type, "response.completed");
  assert.match(events[0].raw, /^event: response\.created\r?\n/);
});

await test("error classification: in-band + HTTP", () => {
  const e1 = T.extractInBandError({ type: "error", code: "rate_limit_exceeded", message: "Rate limit reached" });
  assert.equal(e1.retryable, true); assert.equal(e1.rateLimited, true);
  const e2 = T.extractInBandError({ type: "response.failed", response: { error: { code: "context_length_exceeded", message: "too long" } } });
  assert.equal(e2.retryable, false);
  const e3 = T.extractInBandError({ type: "error", code: "server_error", message: "overloaded" });
  assert.equal(e3.retryable, true);
  const busy = T.extractInBandError({ type: "error", code: "server_error", message: "Temporarily unavailable, try again" });
  assert.equal(busy.retryable, true);
  assert.equal(busy.rateLimited, false);
  assert.equal(T.classifyHttpFailure(400, '{"error":{"message":"Context limit reached"}}', {}).terminal, true);
  const f401 = T.classifyHttpFailure(401, "{\"error\":{\"message\":\"bad token\"}}", {});
  assert.equal(f401.unauthorized, true);
  const f429 = T.classifyHttpFailure(429, "{\"error\":{\"type\":\"usage_limit_reached\",\"message\":\"limit\",\"resets_in_seconds\":30}}", {});
  assert.equal(f429.rateLimited, true);
  assert.ok(f429.cooldownUntil > Date.now() + 20_000);
  const f429r = T.classifyHttpFailure(429, "{}", { "retry-after": "12" });
  assert.ok(f429r.cooldownUntil > Date.now() + 8_000);
  const reset = Date.now() + 4 * 86400_000;
  assert.equal(T.classifyHttpFailure(429, JSON.stringify({ error: { resets_at: reset } }), { "retry-after": "5" }).cooldownUntil, reset);
  const stale = T.classifyHttpFailure(429, '{"error":{"resets_at":123,"resets_in_seconds":40}}', {});
  assert.ok(Math.abs(stale.cooldownUntil - Date.now() - 40_000) < 1000);
  assert.equal(T.quotaExhausted({ quota: { primaryUsedPercent: 100, updatedAt: Date.now() - 301_000 } }), false);
  const f400 = T.classifyHttpFailure(400, "{\"detail\":\"The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.\",\"error\":{\"type\":\"invalid_request_error\",\"code\":\"model_not_found\",\"message\":\"not supported\"}}", {});
  assert.equal(f400.terminal, true); assert.equal(f400.code, "model_not_found");
  const f503 = T.classifyHttpFailure(503, "down", {});
  assert.equal(f503.retryable, true);
});

await test("token-sharing accounts read plan usage with their own sign-in", () => {
  // OpenCode's token-sharing connections store no account id: it is a claim of the access token.
  const jwt = (claims) => `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
  assert.equal(T.chatgptAccountIdFromToken(jwt({ chatgpt_account_id: "acct-top" })), "acct-top");
  assert.equal(T.chatgptAccountIdFromToken(jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-nested" } })), "acct-nested");
  assert.equal(T.chatgptAccountIdFromToken(jwt({ organizations: [{ id: "org-1" }, { id: "org-2" }] })), "org-1");
  assert.equal(T.chatgptAccountIdFromToken(jwt({ email: "person@example.com" })), "");
  for (const bad of ["", "abc", "a.b.c"]) assert.equal(T.chatgptAccountIdFromToken(bad), "", bad);
  const sharing = { format: "opencode", opencodeMethod: "chatgpt-token-sharing", email: "nobody-token-sharing@example.com" };
  assert.equal(T.accountConfirmed(sharing), false, "unconfirmed until its own sign-in reads usage");
  assert.equal(T.accountConfirmed({ ...sharing, usageConfirmed: true }), true);
  assert.equal(T.accountConfirmed({ ...sharing, usageConfirmed: false }), false);
  assert.equal(T.accountConfirmed({ format: "opencode", opencodeMethod: "chatgpt-browser", email: "nobody-browser@example.com" }), true);
  assert.equal(T.accountConfirmed({ format: "json", file: "auth.json" }), true);
  // A rejected sign-in is retried with backoff instead of on every poll.
  const failing = { usageConfirmed: true };
  assert.deepEqual([1, 2, 3, 4, 5, 6, 9].map(() => T.scheduleUsageRetry(failing)), [5, 10, 20, 40, 60, 60, 60]);
  assert.equal(failing.usageConfirmed, false);
  assert.ok(Math.abs(failing.usageRetryAt - Date.now() - 60 * 60_000) < 1000);
  assert.equal(T.describeUsageError('{"detail":"Unauthorized"}'), " (Unauthorized)");
  assert.equal(T.describeUsageError('{"detail":{"message":"Missing account","code":"x"}}'), " (Missing account)");
  assert.equal(T.describeUsageError('{"error":{"message":"Nope"}}'), " (Nope)");
  assert.equal(T.describeUsageError("<html>cloudflare</html>"), "");
  // Browser cookies: accept every form a user is likely to paste.
  const pairs = "oai-did=d1; __Secure-next-auth.session-token.0=abc; __Secure-next-auth.session-token.1=def";
  assert.equal(T.sanitizeBrowserCookie(pairs), pairs);
  assert.equal(T.sanitizeBrowserCookie(`Cookie: ${pairs}`), pairs);
  assert.equal(T.sanitizeBrowserCookie(`{\n  "cookie": "${pairs}"\n}`), pairs);
  assert.equal(T.sanitizeBrowserCookie({ headers: { cookie: ` ${pairs} ` } }), pairs);
  assert.equal(T.sanitizeBrowserCookie({ cookie: pairs }), pairs);
  assert.equal(T.sanitizeBrowserCookie("Cookie: just-a-word"), "");
  assert.equal(T.sanitizeBrowserCookie("x".repeat(20000)), "");
  // A request copied with "Copy as fetch" carries both the cookie and the token.
  const snippet = 'fetch("https://chatgpt.com/backend-api/wham/usage", { "headers": { "authorization": "Bearer eyJh.eyJi.eyJz", "cookie": "oai-did=d1; _account=a1" }, "method": "GET" })';
  assert.equal(T.sanitizeBrowserCookie(snippet), "oai-did=d1; _account=a1");
  assert.equal(T.pastedBearer(snippet), "eyJh.eyJi.eyJz");
  assert.equal(T.pastedBearer('{"headers":{"cookie":"oai-did=d1"}}'), "");
  // The account check reports when the plan's current offer ends.
  const check = { accounts: { default: { account: { plan_type: "free" }, entitlement: { has_active_subscription: false } }, "acct-1": { account: { plan_type: "team", is_trial: false }, entitlement: { has_active_subscription: true, cancels_at: "2027-02-01T16:48:16+00:00", expires_at: "2027-02-01T22:48:16+00:00" }, last_active_subscription: { will_renew: false } } } };
  const offer = T.parseEntitlement(check, "acct-1");
  assert.equal(offer.planType, "team"); assert.equal(offer.willRenew, false); assert.equal(offer.endsAt, Date.parse("2027-02-01T16:48:16+00:00"));
  assert.equal(T.parseEntitlement(check, "unknown").endsAt, offer.endsAt, "the only paid workspace is used when the id is unknown");
  const renewing = T.parseEntitlement({ accounts: { a: { account: { plan_type: "plus", is_trial: true }, entitlement: { has_active_subscription: true, renews_at: "2027-01-15T00:00:00Z" }, last_active_subscription: { will_renew: true } } } }, "a");
  assert.equal(renewing.endsAt, 0); assert.equal(renewing.renewsAt, Date.parse("2027-01-15T00:00:00Z")); assert.equal(renewing.isTrial, true);
  assert.equal(T.parseEntitlement({ accounts: {} }, "a"), null);
  // The page script runs inside the signed-in chatgpt.com tab.
  const script = T.browserFeedScript("http://127.0.0.1:17340");
  assert.ok(script.includes('"/api/auth/session"') && script.includes('"/backend-api/wham/usage"') && script.includes('credentials: "include"'), "script reads the tab's session and the usage");
  assert.ok(script.includes("found.sessionToken = j.sessionToken") && script.includes("found.token = j.accessToken") && script.includes("found.expires = j.expires"), "script keeps the session, its token and expiry");
  assert.ok(script.includes('"/cookie?paste="') && script.includes("window.open(url") && script.includes("document.execCommand(\"copy\")") && script.includes("window.__codexProxyFeed = setInterval"), "script hands the text to the plugin page and copies it");
  assert.ok(T.browserFeedScript("http://127.0.0.1:18999").includes('"http://127.0.0.1:18999"'), "script opens the plugin on its own address");
  assert.ok(!script.includes("fetch(plugin"), "chatgpt.com may block requests to the proxy, so the script opens its page instead");
});

await test("modelDisplayInfo maps catalog entries", () => {
  const info = T.modelDisplayInfo({
    slug: "gpt-5.6-luna", display_name: "GPT-5.6-Luna", context_window: 272000, default_reasoning_level: "medium",
    supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }], input_modalities: ["text", "image"],
  });
  assert.equal(info.slug, "gpt-5.6-luna");
  assert.equal(info.name, "GPT-5.6-Luna");
  assert.equal(info.context, 272000);
  assert.equal(info.output, 128000);
  assert.deepEqual(info.efforts, ["low", "medium", "high"]);
  assert.equal(info.defaultEffort, "medium");
  assert.deepEqual(info.input, ["text", "image"]);
});

await test("opencodeEffortFor maps Codex-only tiers to OpenCode-valid efforts", () => {
  for (const e of ["none", "minimal", "low", "medium", "high", "xhigh", "max"]) assert.equal(T.opencodeEffortFor(e), e);
  assert.equal(T.opencodeEffortFor("ultra"), "max");
  assert.equal(T.opencodeEffortFor("persistent"), "max");
  assert.equal(T.opencodeEffortFor("PERSISTENT"), "max");
  assert.equal(T.opencodeEffortFor("some-future-tier"), "max");
  // every effort of the gpt-6.3-astra catalog entry (incl. ultra/persistent) maps into the allowed set
  const astra = T.modelDisplayInfo({ slug: "gpt-6.3-astra", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }, { effort: "xhigh" }, { effort: "max" }, { effort: "ultra" }, { effort: "persistent" }] });
  assert.deepEqual(astra.efforts.map(T.opencodeEffortFor), ["low", "medium", "high", "xhigh", "max", "max", "max"]);

  // UI variants: on models with ultra, the max label is folded into ultra so the
  // OpenCode UI shows "ultra" while the wire value stays the valid "max".
  const solVariants = T.opencodeVariantsFor(["low", "medium", "high", "xhigh", "max", "ultra"]);
  assert.deepEqual(solVariants.map((v) => v.id), ["low", "medium", "high", "xhigh", "ultra"]);
  assert.equal(solVariants.at(-1).settings.reasoningEffort, "max");
  assert.equal(T.opencodeDefaultVariant("max", solVariants), "ultra");
  assert.equal(T.opencodeDefaultVariant("medium", solVariants), "medium");
  assert.equal(T.opencodeDefaultVariant("bogus", solVariants), null);
  assert.deepEqual(T.opencodeVariantsFor(["low", "medium", "high", "xhigh", "max"]).map((v) => v.id), ["low", "medium", "high", "xhigh", "max"]);
  const astraVariants = T.opencodeVariantsFor(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
  assert.deepEqual(astraVariants.map((v) => v.id), ["low", "medium", "high", "xhigh", "ultra", "persistent"]);
  assert.equal(astraVariants.find((v) => v.id === "ultra").settings.reasoningEffort, "max");
  assert.equal(astraVariants.find((v) => v.id === "persistent").settings.reasoningEffort, "max");
  for (const v of [...solVariants, ...astraVariants]) assert.ok(T.OPENCODE_REASONING_EFFORTS.includes(v.settings.reasoningEffort), `${v.id} ${v.settings.reasoningEffort}`);

  // the manual provider snippet must only contain OpenCode-valid efforts, and
  // models with ultra must expose ultra (not a duplicate max label)
  const snippet = JSON.parse(fs.readFileSync(path.join(ROOT, "opencode.codex.json"), "utf8"));
  for (const model of Object.values(snippet.providers.codex.models)) {
    const ids = (model.variants || []).map((v) => v.id);
    if (ids.includes("ultra")) assert.ok(!ids.includes("max"), `max duplicate on ${model.name}`);
    for (const v of model.variants || []) {
      assert.ok(T.OPENCODE_REASONING_EFFORTS.includes(v.settings.reasoningEffort), `${v.id} ${v.settings.reasoningEffort}`);
      if (v.id === "ultra") assert.equal(v.settings.reasoningEffort, "max");
    }
  }
  // every model in the manual provider snippet carries the same pricing as the dashboard
  for (const [id, model] of Object.entries(snippet.providers.codex.models)) {
    const p = T.PRICING[id];
    assert.ok(p, `pricing ${id}`);
    assert.deepEqual(model.cost, { input: p.input, output: p.output, cache: { read: p.cacheRead, write: p.cacheWrite } }, `cost for ${id}`);
  }
  // all 13 catalog models are in the snippet; 6.0 models and 6.2-with-6.3 are disabled by default
  const slugs = Object.keys(snippet.providers.codex.models);
  assert.equal(slugs.length, 13);
  const disabledIds = Object.entries(snippet.providers.codex.models).filter(([, m]) => m.disabled === true).map(([id]) => id).sort();
  assert.deepEqual(disabledIds, ["gpt-6-astra", "gpt-6-luna", "gpt-6-sol", "gpt-6.2-astra"]);
  for (const id of disabledIds) assert.equal(T.isDefaultDisabledModel(id, slugs), true, `${id} disabled by default`);
  for (const id of ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-5.6-luna", "gpt-reserve", "codex-auto-review"]) {
    assert.equal(T.isDefaultDisabledModel(id, slugs), false, `${id} enabled by default`);
  }
});

await test("OpenCode defaults hide separate Fast aliases and keep base models available", () => {
  const { providers } = JSON.parse(fs.readFileSync(path.join(ROOT, "opencode.codex.json"), "utf8"));
  const aliases = providers.openai.models;
  for (const id of ["gpt-5.6-luna", "gpt-6-astra", "gpt-6-luna", "gpt-6-sol", "gpt-6.1-sol",
    "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"]) {
    assert.equal(aliases[`${id}-fast`]?.disabled, true, id);
    assert.equal(aliases[id], undefined);
    assert.equal(T.isDefaultDisabledModel(`${id}-fast`), true);
  }
  assert.equal(T.isDefaultDisabledModel("alias", [], "GPT-6.3 Astra Fast"), true);
  assert.equal(T.isDefaultDisabledModel("gpt-6.3-astra", [], "GPT-6.3 Astra"), false);
});

await test("estimateCost: per-model pricing, cache discount and >272k tier", () => {
  const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;
  assert.ok(near(T.estimateCost("gpt-5.6-luna", { input: 100_000, output: 1_000_000, cached: 0 }), 0.02 + 1.2));
  assert.ok(near(T.estimateCost("gpt-5.6-luna", { input: 100_000, output: 0, cached: 100_000 }), 0.002));
  assert.ok(near(T.estimateCost("gpt-5.6-luna", { input: 500_000, output: 0, cached: 0 }), 0.2)); // tier: $0.4/M above 272k
  assert.ok(near(T.estimateCost("gpt-5.6-luna", { input: 1_000_000, output: 1_000_000, cached: 0 }), 2.2)); // tiered: $0.4 + $1.8
  assert.ok(near(T.estimateCost("gpt-5.6-luna", { input: 12, output: 6, cached: 4 }), 8.88e-6));
  assert.ok(near(T.estimateCost("gpt-6.3-astra", { input: 1_000_000, output: 0, cached: 0 }), 16)); // tier >272k
  assert.ok(near(T.estimateCost("gpt-6.3-astra", { input: 1000, output: 1000, cached: 0 }), (1000 * 8 + 1000 * 40) / 1e6));
  assert.ok(near(T.estimateCost("codex/gpt-5.6-sol", { input: 0, output: 1_000_000, cached: 0 }), 30));
  assert.equal(T.estimateCost("unknown-model", { input: 1_000_000, output: 1_000_000, cached: 0 }), 0);
  for (const id of ["gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-reserve", "codex-auto-review"]) {
    assert.ok(T.PRICING[id] && T.PRICING[id].input > 0 && T.PRICING[id].output > 0, `pricing ${id}`);
  }
  // OpenCode V2 Model.Info cost: base tier + context threshold tiers
  const lunaCost = T.opencodeCostFor("gpt-5.6-luna");
  assert.deepEqual(lunaCost[0], { input: 0.2, output: 1.2, cache: { read: 0.02, write: 0.25 } });
  assert.deepEqual(lunaCost[1], { tier: { type: "context", size: 272000 }, input: 0.4, output: 1.8, cache: { read: 0.04, write: 0.5 } });
  assert.deepEqual(T.opencodeCostFor("unknown-model"), [{ input: 0, output: 0, cache: { read: 0, write: 0 } }]);
  for (const id of ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-reserve", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "codex-auto-review"]) {
    const c = T.opencodeCostFor(id)[0];
    assert.ok(c.input > 0 && c.output > 0, `opencode cost ${id}`);
  }
  // quota exhaustion: >=99% in a live window (5h or weekly), fresh again after reset
  const now = Date.now();
  assert.equal(T.quotaExhausted({ quota: { primaryUsedPercent: 100, primaryResetAt: now + 3600e3 } }), true);
  assert.equal(T.quotaExhausted({ quota: { primaryUsedPercent: 100, primaryResetAt: now - 1000 } }), false);
  assert.equal(T.quotaExhausted({ quota: { primaryUsedPercent: 99, primaryResetAt: now + 3600e3 } }), true);
  assert.equal(T.quotaExhausted({ quota: { primaryUsedPercent: 98, primaryResetAt: now + 3600e3 } }), false);
  assert.equal(T.quotaExhausted({ quota: { secondaryUsedPercent: 100, secondaryResetAt: now + 3600e3 } }), true);
});

await test("parseAccountFile: Codex and CLIProxyAPI formats", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-proxy-unit-"));
  const f1 = path.join(dir, "auth.json");
  fs.writeFileSync(f1, JSON.stringify(codexAuthFile({ email: "a@example.com", accountId: "acc-a", refreshToken: "rt-a" })));
  const a = T.parseAccountFile(f1);
  assert.equal(a.accountId, "acc-a");
  assert.equal(a.email, "a@example.com");
  assert.equal(a.planType, "plus");
  assert.equal(a.refreshToken, "rt-a");
  assert.equal(a.format, "codex");
  assert.ok(a.expiresAt > Date.now() + 3000_000);
  const f2 = path.join(dir, "codex-acc-b-b@example.com-plus.json");
  fs.writeFileSync(f2, JSON.stringify(codexAuthFile({ email: "b@example.com", accountId: "acc-b", refreshToken: "rt-b", format: "cli-proxy" })));
  const b = T.parseAccountFile(f2);
  assert.equal(b.accountId, "acc-b");
  assert.equal(b.format, "cli-proxy");
  const f3 = path.join(dir, "apikey.json");
  fs.writeFileSync(f3, JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-x" }));
  assert.equal(T.parseAccountFile(f3), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Integration harness: mock Codex upstream + OAuth token endpoint
// ---------------------------------------------------------------------------

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function sseBlock(type, obj, withEvent = true) {
  const data = JSON.stringify({ type, ...obj });
  return `${withEvent ? `event: ${type}\n` : ""}data: ${data}\n\n`;
}

function makeSuccessEvents({ model, text = "hello from codex", toolCalls = [], usage, id = "resp_test_1", reasoning = null }) {
  const output = [];
  const blocks = [];
  let seq = 0;
  const created = { id, object: "response", created_at: Math.floor(Date.now() / 1000), status: "in_progress", model, output: [] };
  blocks.push(sseBlock("response.created", { sequence_number: seq++, response: created }));
  blocks.push(sseBlock("response.in_progress", { sequence_number: seq++, response: created }));
  if (reasoning) {
    blocks.push(sseBlock("response.output_item.added", { sequence_number: seq++, output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [] } }));
    blocks.push(sseBlock("response.reasoning_summary_text.delta", { sequence_number: seq++, item_id: "rs_1", output_index: 0, summary_index: 0, delta: reasoning }));
    output.push({ type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: reasoning }] });
  }
  if (text) {
    const oi = output.length;
    blocks.push(sseBlock("response.output_item.added", { sequence_number: seq++, output_index: oi, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } }));
    blocks.push(sseBlock("response.output_text.delta", { sequence_number: seq++, item_id: "msg_1", output_index: oi, content_index: 0, delta: text }));
    blocks.push(sseBlock("response.output_text.done", { sequence_number: seq++, item_id: "msg_1", output_index: oi, content_index: 0, text }));
    output.push({ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text }] });
  }
  for (let i = 0; i < toolCalls.length; i++) {
    const tc = toolCalls[i];
    const oi = output.length;
    blocks.push(sseBlock("response.output_item.added", { sequence_number: seq++, output_index: oi, item: { type: "function_call", id: tc.id || `fc_${i}`, call_id: tc.call_id, name: tc.name, arguments: "" } }));
    if (tc.arguments) {
      blocks.push(sseBlock("response.function_call_arguments.delta", { sequence_number: seq++, item_id: tc.id || `fc_${i}`, output_index: oi, delta: tc.arguments }));
    }
    blocks.push(sseBlock("response.output_item.done", { sequence_number: seq++, output_index: oi, item: { type: "function_call", id: tc.id || `fc_${i}`, call_id: tc.call_id, name: tc.name, arguments: tc.arguments || "" } }));
    output.push({ type: "function_call", id: tc.id || `fc_${i}`, call_id: tc.call_id, name: tc.name, arguments: tc.arguments || "" });
  }
  const u = usage || { input_tokens: 12, output_tokens: 6, total_tokens: 18, input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 1 } };
  const finalResp = { ...created, status: "completed", completed_at: Math.floor(Date.now() / 1000), output, usage: u };
  blocks.push(sseBlock("response.completed", { sequence_number: seq++, response: finalResp }));
  return { blocks, response: finalResp };
}

const MOCK_MODELS = [
  { slug: "gpt-5.6-luna", display_name: "GPT-5.6-Luna", description: "fast", default_reasoning_level: "medium", supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }], context_window: 272000, input_modalities: ["text", "image"], visibility: "list", supported_in_api: true, priority: 12 },
  { slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", description: "flagship", default_reasoning_level: "low", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "ultra" }], context_window: 272000, input_modalities: ["text", "image", "audio"], visibility: "list", supported_in_api: true, priority: 1 },
];

function startMock() {
  const state = {
    requests: [],
    tokenRequests: [],
    quotaHandler: null,
    handler: null, // (body, headers, res, reqInfo) => void|Promise
    tokenHandler: null, // (form, res) => void
    modelRequests: 0,
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const text = Buffer.concat(chunks).toString("utf8");
    const headers = req.headers;
    if (req.url === "/wham/usage" && state.quotaHandler) return state.quotaHandler(headers, res);
    if (req.url.startsWith("/backend-api/codex/responses")) {
      let body = null;
      try { body = JSON.parse(text); } catch {}
      const info = { body, text, headers, url: req.url };
      state.requests.push(info);
      if (!state.handler) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "no mock handler" } }));
        return;
      }
      try { await state.handler(body, headers, res, info); } catch (e) { try { res.destroy(e); } catch {} }
      return;
    }
    if (req.url.startsWith("/oauth/token")) {
      const form = Object.fromEntries(new URLSearchParams(text));
      state.tokenRequests.push(form);
      if (state.tokenHandler) { state.tokenHandler(form, res); return; }
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_request", error_description: "no token handler" }));
      return;
    }
    if (req.url.startsWith("/backend-api/codex/models")) {
      state.modelRequests++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ models: MOCK_MODELS }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, state, port: server.address().port })));
}

async function startProxy(mockPort, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-proxy-it-"));
  const home = path.join(dir, "home");
  const codexHome = path.join(home, ".codex");
  fs.mkdirSync(codexHome, { recursive: true });
  const port = await freePort();
  const env = {
    ...process.env,
    HOME: home, USERPROFILE: home,
    CODEX_HOME: codexHome,
    CODEX_PROXY_PORT: String(port),
    CODEX_PROXY_UPSTREAM: `http://127.0.0.1:${mockPort}/backend-api/codex`,
    CODEX_PROXY_TOKEN_URL: `http://127.0.0.1:${mockPort}/oauth/token`,
    CODEX_PROXY_STATE: path.join(dir, "state.json"),
    CODEX_PROXY_USAGE_JSONL: path.join(dir, "usage.jsonl"),
    CODEX_PROXY_USAGE_JSON: path.join(dir, "usage.json"),
    CODEX_PROXY_LOG: path.join(dir, "proxy.log"),
    CODEX_PROXY_STDERR: "0",
    CODEX_PROXY_QUIET: "1",
    CODEX_PROXY_USAGE_URL: "off",
    CODEX_PROXY_OPENCODE_DB: "off",
    ...extraEnv,
  };
  delete env.CODEX_PROXY_AUTH_FILES;
  if (extraEnv.CODEX_PROXY_AUTH_FILES) env.CODEX_PROXY_AUTH_FILES = extraEnv.CODEX_PROXY_AUTH_FILES;
  const child = spawn(process.execPath, [INDEX], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  let healthy = false;
  while (Date.now() < deadline) {
    if (child.exitCode != null) throw new Error(`proxy exited early (${child.exitCode}): ${stderr}`);
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) { healthy = true; break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!healthy) { try { child.kill(); } catch {} throw new Error(`proxy did not become healthy: ${stderr}`); }
  return {
    dir, home, codexHome, port, base, child,
    authFile: path.join(codexHome, "auth.json"),
    writeAuth(obj) { fs.mkdirSync(codexHome, { recursive: true }); fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify(obj, null, 2)); },
    async stop() {
      try { child.kill(); } catch {}
      await new Promise((r) => { const t = setTimeout(r, 2000); child.once("exit", () => { clearTimeout(t); r(); }); });
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    },
  };
}

function readSse(text) {
  const events = [];
  for (const block of text.split(/\n\n+/)) {
    const lines = block.split(/\r?\n/);
    let data = null, event = null;
    for (const l of lines) {
      if (l.startsWith("event:")) event = l.slice(6).trim();
      if (l.startsWith("data:")) data = (data == null ? "" : data + "\n") + l.slice(5).replace(/^ /, "");
    }
    if (data != null) {
      let json = null;
      try { json = JSON.parse(data); } catch {}
      events.push({ event, data, json });
    }
  }
  return events;
}

// ---------------------------------------------------------------------------
// Integration tests
// ---------------------------------------------------------------------------

await test("it: /v1/responses streams, normalises codex headers/body, records usage", async () => {
  const mock = await startMock();
  const { blocks, response } = makeSuccessEvents({ model: "gpt-5.6-luna", text: "hello!", reasoning: "thinking..." });
  mock.state.handler = (body, headers, res) => {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "x-codex-primary-used-percent": "7",
      "x-codex-secondary-used-percent": "1.5",
      "x-codex-primary-reset-at": String(Math.floor(Date.now() / 1000) + 300),
      "x-codex-secondary-reset-at": String(Math.floor(Date.now() / 1000) + 5000),
      "x-codex-plan-type": "plus",
    });
    for (const b of blocks) res.write(b);
    res.end();
  };
  const proxy = await startProxy(mock.port);
  try {
    proxy.writeAuth(codexAuthFile({ email: "alice@example.com", accountId: "acct-alice", refreshToken: "rt-alice" }));
    const body = {
      model: "gpt-5.6-luna",
      instructions: "You are a helpful assistant.",
      input: [{ type: "message", role: "system", content: [{ type: "input_text", text: "sys" }] }, { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      tools: [{ type: "function", name: "read", description: "read", parameters: { type: "object", properties: {} } }],
      stream: true,
      temperature: 0.3,
      store: true,
      previous_response_id: "resp_prev",
      max_completion_tokens: 4,
    };
    const r = await fetch(`${proxy.base}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-opencode-session-id": "ses_it_1" },
      body: JSON.stringify(body),
    });
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /text\/event-stream/);
    const text = await r.text();
    assert.ok(!text.includes(": keepalive") || text.includes("response.output_text.delta"));
    const events = readSse(text);
    assert.deepEqual(events.map((e) => e.json.type), [
      "response.created", "response.in_progress", "response.output_item.added",
      "response.reasoning_summary_text.delta", "response.output_item.added",
      "response.output_text.delta", "response.output_text.done", "response.completed",
    ]);
    assert.equal(events.find((e) => e.json.type === "response.output_text.delta").json.delta, "hello!");

    // upstream request assertions
    assert.equal(mock.state.requests.length, 1);
    const up = mock.state.requests[0];
    assert.equal(up.url, "/backend-api/codex/responses");
    assert.match(up.headers.authorization, /^Bearer ey/);
    assert.equal(up.headers["chatgpt-account-id"], "acct-alice");
    assert.equal(up.headers.originator, "codex-tui");
    assert.match(up.headers["user-agent"], /^codex-tui\//);
    assert.equal(up.headers["x-codex-routing-hint"], "model=gpt-5.6-luna");
    assert.ok(up.headers["session-id"]);
    assert.equal("session_id" in up.headers, true);
    assert.equal(up.body.model, "gpt-5.6-luna");
    assert.equal(up.body.stream, true);
    assert.equal(up.body.store, false);
    assert.equal(up.body.temperature, undefined);
    assert.equal(up.body.previous_response_id, undefined);
    assert.equal(up.body.max_output_tokens, 16);
    assert.equal(up.body.instructions, "You are a helpful assistant.");
    assert.equal(up.body.input[0].role, "developer");
    assert.deepEqual(up.body.include, ["reasoning.encrypted_content"]);
    assert.match(up.body.prompt_cache_key, /^[0-9a-f-]{36}$/);

    // provider transform not invoked in standalone; status/usage/accounts inspectable
    const st = await (await fetch(`${proxy.base}/status`)).json();
    assert.equal(st.accounts.length, 1);
    assert.equal(st.accounts[0].label, "al…@example.com");
    assert.equal(st.accounts[0].plan, "plus");
    assert.equal(st.accounts[0].quota.primaryUsedPercent, 7);
    assert.equal(st.accounts[0].quota.secondaryUsedPercent, 1.5);
    assert.equal(st.accounts[0].liveSessions, 1);
    assert.equal(st.pins.length, 1);
    assert.equal(st.pins[0].session, "ses_it_1");
    const us = await (await fetch(`${proxy.base}/usage`)).json();
    assert.equal(us.windows.all.requests, 1);
    assert.equal(us.windows.all.input, 12);
    assert.equal(us.windows.all.output, 6);
    assert.equal(us.windows.all.cached, 4);
    assert.equal(us.windows.all.reasoning, 1);
    assert.equal(us.windows.all.perModel["gpt-5.6-luna"].requests, 1);
    assert.equal(us.windows.all.perAccount["alice@example.com"].requests, 1);
  } finally {
    await proxy.stop();
    mock.server.close();
  }
});

await test("it: non-stream /v1/responses returns the response object", async () => {
  const mock = await startMock();
  const { blocks } = makeSuccessEvents({ model: "gpt-5.6-luna", text: "nonstream" });
  mock.state.handler = (body, headers, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const b of blocks) res.write(b);
    res.end();
  };
  const proxy = await startProxy(mock.port);
  try {
    proxy.writeAuth(codexAuthFile({ email: "n@example.com", accountId: "acct-n" }));
    const r = await fetch(`${proxy.base}/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json", "x-opencode-session-id": "ses_ns" },
      body: JSON.stringify({ model: "gpt-5.6-luna", input: "hi", stream: false }),
    });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.object, "response");
    assert.equal(j.status, "completed");
    assert.equal(j.output[0].content[0].text, "nonstream");
    assert.equal(j.usage.total_tokens, 18);
    assert.equal(mock.state.requests[0].body.stream, true); // upstream is always streamed
    const st = await (await fetch(`${proxy.base}/status`)).json();
    assert.equal(st.accounts[0].liveSessions, 1);
  } finally {
    await proxy.stop();
    mock.server.close();
  }
});

await test("it: retries 503 then succeeds (pre-commit) and keeps the client open with keepalive", async () => {
  const mock = await startMock();
  const { blocks } = makeSuccessEvents({ model: "gpt-5.6-luna", text: "after retry" });
  let n = 0;
  mock.state.handler = (body, headers, res) => {
    n++;
    if (n === 1) {
      setTimeout(() => {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Service temporarily unavailable", type: "server_error" } }));
      }, 250);
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const b of blocks) res.write(b);
    res.end();
  };
  const proxy = await startProxy(mock.port, { CODEX_PROXY_KEEPALIVE_MS: "100" });
  try {
    proxy.writeAuth(codexAuthFile({ email: "r@example.com", accountId: "acct-r" }));
    const r = await fetch(`${proxy.base}/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json", "x-opencode-session-id": "ses_retry" },
      body: JSON.stringify({ model: "gpt-5.6-luna", input: "hi", stream: true }),
    });
    const text = await r.text();
    assert.equal(n, 2);
    assert.match(text, /: keepalive/);
    const events = readSse(text);
    assert.equal(events.at(-1).json.type, "response.completed");
    assert.equal(events.find((e) => e.json.type === "response.output_text.delta").json.delta, "after retry");
    const st = await (await fetch(`${proxy.base}/status`)).json();
    assert.ok(st.retries >= 1);
    assert.ok(st.recentErrors.length >= 1);
  } finally {
    await proxy.stop();
    mock.server.close();
  }
});

await test("it: 429 cools the pinned account and fails over to the second account", async () => {
  const mock = await startMock();
  const { blocks } = makeSuccessEvents({ model: "gpt-5.6-luna", text: "from B" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-proxy-auth-"));
  const extraDir = path.join(dir, "extra");
  fs.mkdirSync(extraDir, { recursive: true });
  const a = codexAuthFile({ email: "a@example.com", accountId: "acct-a", refreshToken: "rt-a", expiresInSec: 7200 });
  const b = codexAuthFile({ email: "b@example.com", accountId: "acct-b", refreshToken: "rt-b", expiresInSec: 7200 });
  const aTok = a.tokens.access_token;
  fs.writeFileSync(path.join(extraDir, "a.json"), JSON.stringify(a));
  fs.writeFileSync(path.join(extraDir, "b.json"), JSON.stringify(b));
  mock.state.handler = (body, headers, res) => {
    if (headers.authorization === `Bearer ${aTok}`) {
      res.writeHead(429, { "content-type": "application/json", "x-codex-primary-used-percent": "100" });
      res.end(JSON.stringify({ error: { type: "usage_limit_reached", message: "The usage limit has been reached", resets_in_seconds: 3600 } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "x-codex-primary-used-percent": "0" });
    for (const b2 of blocks) res.write(b2);
    res.end();
  };
  const proxy = await startProxy(mock.port, { CODEX_PROXY_AUTH_DIR: extraDir });
  try {
    const accs = await (await fetch(`${proxy.base}/accounts`)).json();
    assert.equal(accs.accounts.length, 2);
    const idA = accs.accounts.find((x) => x.source === "a.json").id;
    const idB = accs.accounts.find((x) => x.source === "b.json").id;
    let r = await fetch(`${proxy.base}/accounts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pin: { session: "ses_failover", account: idA } }) });
    assert.equal(r.status, 200);
    r = await fetch(`${proxy.base}/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json", "x-opencode-session-id": "ses_failover" },
      body: JSON.stringify({ model: "gpt-5.6-luna", input: "hi", stream: false }),
    });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.output[0].content[0].text, "from B");
    assert.equal(mock.state.requests.length, 2);
    const st = await (await fetch(`${proxy.base}/status`)).json();
    const sa = st.accounts.find((x) => x.id === idA), sb = st.accounts.find((x) => x.id === idB);
    assert.equal(sa.cooling, true);
    assert.equal(sa.quota.primaryUsedPercent, 100);
    assert.ok(Math.abs(sa.quota.primaryResetAt - Date.now() - 3600_000) < 10_000);
    assert.equal(sa.cooldownUntil, sa.quota.primaryResetAt);
    assert.equal(sb.cooling, false);
    const pin = st.pins.find((p) => p.session === "ses_failover");
    assert.equal(pin.account, idB);
  } finally {
    await proxy.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    mock.server.close();
  }
});

await test("it: streamed quota updates preserve other windows and ignore unrelated meters", async () => {
  const mock = await startMock();
  const model = "gpt-6.3-astra";
  const { blocks } = makeSuccessEvents({ model });
  const reset = Math.floor(Date.now() / 1000) + 3600;
  mock.state.handler = (_body, _headers, res) => {
    res.writeHead(200, { "content-type": "text/event-stream", "x-codex-secondary-used-percent": "18" });
    res.write(sseBlock("codex.rate_limits", { rate_limits: { primary: { used_percent: 99, reset_at: reset, window_minutes: 300 } } }));
    res.write(sseBlock("codex.rate_limits", { rate_limits: {
      primary: { used_percent: 0, reset_at: reset + 3600 }, secondary: { used_percent: 0, reset_after_seconds: 604800 },
    } }));
    res.write(sseBlock("codex.rate_limits", { metered_limit_name: "codex_code_review", rate_limits: { primary: { used_percent: 2 } } }));
    res.write(sseBlock("codex.rate_limits", { rate_limits: { secondary: { used_percent: "bad" } } }));
    res.end(blocks.join(""));
  };
  const proxy = await startProxy(mock.port);
  try {
    proxy.writeAuth(codexAuthFile({ email: "events@example.com", accountId: "acct-events" }));
    const r = await fetch(`${proxy.base}/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, input: "hi", stream: true }),
    });
    const text = await r.text();
    assert.ok(!text.includes("codex.rate_limits"));
    assert.equal(readSse(text).at(-1).json.type, "response.completed");
    const [account] = (await (await fetch(`${proxy.base}/status`)).json()).accounts;
    assert.equal(account.quota.primaryUsedPercent, 99);
    assert.equal(account.quota.secondaryUsedPercent, 18);
    assert.equal(account.cooldownUntil, reset * 1000);
    assert.equal(account.cooling, true);
    assert.equal(account.active, false);
  } finally {
    await proxy.stop();
    mock.server.close();
  }
});

await test("it: missing, invalid and rolling zero polls preserve cached windows until their own reset", async () => {
  const mock = await startMock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-quota-"));
  const file = path.join(dir, "cache.json");
  const now = Date.now(), soon = now + 9000_000, later = now + 2 * 86400_000;
  const quotas = {};
  const fixtures = [
    ["cool", 100, soon, 15, later],
    ["weekly", 36, soon, 99, later],
    ["available", 63, soon, 28, later],
    ["reset", 100, now - 1000, 15, later],
    ["partial", 44, soon, 10, later],
    ["offline", 72, soon, 34, later],
    ["fallback", 99, null, 33, later],
  ];
  const files = fixtures.map(([id, primaryUsedPercent, primaryResetAt, secondaryUsedPercent, secondaryResetAt]) => {
    const email = `${id}@example.com`;
    quotas[email] = { primaryUsedPercent, primaryResetAt, secondaryUsedPercent, secondaryResetAt, updatedAt: now - 600_000 };
    const auth = path.join(dir, `${id}.json`);
    fs.writeFileSync(auth, JSON.stringify(codexAuthFile({ email, accountId: id })));
    return auth;
  });
  fs.writeFileSync(file, JSON.stringify({ quotas }));
  const polled = new Set();
  mock.state.quotaHandler = (headers, res) => {
    const id = headers["chatgpt-account-id"];
    polled.add(id);
    res.writeHead(id === "offline" ? 503 : 200, { "content-type": "application/json" });
    const rate_limit = {
      primary_window: { used_percent: 0, reset_after_seconds: 18000, limit_window_seconds: 18000 },
      secondary_window: { used_percent: 0, reset_after_seconds: 604800, limit_window_seconds: 604800 },
    };
    if (id === "partial" || id === "fallback") {
      rate_limit.primary_window.used_percent = " ";
      rate_limit.secondary_window.used_percent = 41;
    }
    res.end(JSON.stringify({ rate_limit }));
  };
  const env = { CODEX_PROXY_STATE: file, CODEX_PROXY_AUTH_FILES: files.join(",") };
  let proxy = await startProxy(mock.port, { ...env, CODEX_PROXY_USAGE_URL: `http://127.0.0.1:${mock.port}/wham/usage` });
  try {
    for (let pass = 0; pass < 2; pass++) {
      const { accounts } = await (await fetch(proxy.base + "/accounts")).json();
      const acc = id => accounts.find(a => a.source === `${id}.json`);
      assert.equal(polled.size, fixtures.length);
      assert.equal(acc("cool").cooldownUntil, soon);
      assert.equal(acc("weekly").cooldownUntil, later);
      for (const [id, p, , w] of fixtures) {
        const a = acc(id);
        assert.equal(a.quota.primaryUsedPercent, id === "reset" ? 0 : p, id);
        assert.equal(a.quota.secondaryUsedPercent, ["partial", "fallback"].includes(id) ? 41 : w, id);
        assert.equal(a.cooling, ["cool", "weekly"].includes(id), id);
      }
      if (!pass) {
        // Force a normal state flush, then restart without a quota source.
        await fetch(proxy.base + "/accounts", { method: "POST", body: JSON.stringify({ setActive: acc("available").id }) });
        await proxy.stop();
        proxy = await startProxy(mock.port, env);
      } else {
        const saved = JSON.parse(fs.readFileSync(file, "utf8"));
        const cached = saved.quotas["available@example.com"];
        cached.secondaryUsedPercent = 32;
        cached.updatedAt = Date.now();
        saved.activeAccount = acc("offline").id;
        fs.writeFileSync(file, JSON.stringify(saved));
        const loaded = await (await fetch(proxy.base + "/accounts", { method: "POST", body: JSON.stringify({ reload: true }) })).json();
        const active = loaded.accounts.find(a => a.active);
        assert.equal(active.id, acc("available").id);
        assert.equal(active.quota.secondaryUsedPercent, 32);
      }
    }
  } finally {
    await proxy.stop();
    mock.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test("it: weekly in-stream failure honors a multi-day reset without exhausting 5h", async () => {
  const mock = await startMock();
  const duration = 3 * 86400;
  mock.state.handler = (_body, _headers, res) => {
    res.writeHead(200, { "content-type": "text/event-stream", "x-codex-primary-used-percent": "31", "x-codex-primary-reset-after-seconds": "600" });
    res.end(sseBlock("response.failed", { response: { error: {
      type: "usage_limit_reached", message: "Weekly limit", resets_in_seconds: duration,
    } } }));
  };
  const proxy = await startProxy(mock.port);
  try {
    proxy.writeAuth(codexAuthFile({ email: "weekly@example.com", accountId: "acct-weekly" }));
    const r = await fetch(`${proxy.base}/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.3-astra", input: "hi", stream: false }),
    });
    assert.equal(r.status, 429);
    const [account] = (await (await fetch(`${proxy.base}/status`)).json()).accounts;
    assert.equal(account.quota.primaryUsedPercent, 31);
    assert.equal(account.quota.secondaryUsedPercent, 100);
    assert.equal(account.cooldownUntil, account.quota.secondaryResetAt);
    assert.ok(Math.abs(account.cooldownUntil - Date.now() - duration * 1000) < 10_000);
    assert.equal(mock.state.requests.length, 1);
  } finally {
    await proxy.stop();
    mock.server.close();
  }
});

await test("it: 401 recovery resets for each request and preserves an unrotated refresh token", async () => {
  const mock = await startMock();
  const model = "gpt-5.6-luna";
  const { blocks } = makeSuccessEvents({ model });
  mock.state.tokenHandler = (_, res) => {
    const n = mock.state.tokenRequests.length;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      access_token: fakeJwt({ n, exp: Math.floor(Date.now() / 1000) + 3600 }),
      refresh_token: n === 1 ? undefined : null, expires_in: 3600,
    }));
  };
  mock.state.handler = (_, headers, res) => {
    const n = mock.state.requests.length;
    if (n % 2 || n > 4) {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "Unauthorized" } }));
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(blocks.join(""));
  };
  const proxy = await startProxy(mock.port);
  try {
    proxy.writeAuth(codexAuthFile({ email: "refresh@example.com", accountId: "test", refreshToken: "rt" }));
    for (const status of [200, 200, 401]) {
      const r = await fetch(`${proxy.base}/v1/responses`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, input: "hi", stream: false, reasoning: { effort: "ultra" } }),
      });
      assert.equal(r.status, status);
      await r.json();
      assert.equal(JSON.parse(fs.readFileSync(proxy.authFile)).tokens.refresh_token, "rt");
    }
    assert.deepEqual(mock.state.tokenRequests.map(f => f.refresh_token), ["rt", "rt", "rt"]);
    assert.equal(mock.state.requests.length, 6);
    for (const request of mock.state.requests) assert.equal(request.body.reasoning.effort, "max");
  } finally {
    await proxy.stop();
    mock.server.close();
  }
});

await test("it: expired JWT triggers OAuth refresh and updates auth.json", async () => {
  const mock = await startMock();
  const { blocks } = makeSuccessEvents({ model: "gpt-5.6-luna", text: "refreshed ok" });
  const oldToken = fakeJwt({ email: "c@example.com", "https://api.openai.com/auth": { chatgpt_account_id: "acct-c", chatgpt_plan_type: "plus" }, exp: Math.floor(Date.now() / 1000) - 10 }); // expired by JWT, but file says future? force via expired field below
  let refreshedToken = "";
  mock.state.tokenHandler = (form, res) => {
    assert.equal(form.grant_type, "refresh_token");
    assert.equal(form.client_id, "app_EMoamEEZ73f0CkXaXp7hrann");
    assert.equal(form.refresh_token, "rt-old");
    refreshedToken = fakeJwt({ email: "c@example.com", "https://api.openai.com/auth": { chatgpt_account_id: "acct-c", chatgpt_plan_type: "plus" }, exp: Math.floor(Date.now() / 1000) + 3600 });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      access_token: refreshedToken,
      refresh_token: "rt-new",
      id_token: fakeJwt({ email: "c@example.com", "https://api.openai.com/auth": { chatgpt_account_id: "acct-c", chatgpt_plan_type: "plus" }, exp: Math.floor(Date.now() / 1000) + 3600 }),
      expires_in: 3600, token_type: "Bearer",
    }));
  };
  mock.state.handler = (body, headers, res) => {
    if (headers.authorization !== `Bearer ${refreshedToken}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Token expired", type: "authentication_error", code: "invalid_api_key" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const b of blocks) res.write(b);
    res.end();
  };
  // Force the proxy to attempt a refresh: token JWT says expired even though expires_in is long:
  const auth = codexAuthFile({ email: "c@example.com", accountId: "acct-c", accessToken: oldToken, refreshToken: "rt-old", expiresInSec: 7200 });
  // parseAccountFile prefers the JWT exp, which is in the past → refresh on first use.
  const proxy = await startProxy(mock.port);
  try {
    proxy.writeAuth(auth);
    const r = await fetch(`${proxy.base}/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json", "x-opencode-session-id": "ses_refresh" },
      body: JSON.stringify({ model: "gpt-5.6-luna", input: "hi", stream: false }),
    });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.output[0].content[0].text, "refreshed ok");
    assert.equal(mock.state.tokenRequests.length, 1);
    assert.equal(mock.state.requests.length, 1);
    assert.equal(mock.state.requests[0].headers.authorization, `Bearer ${refreshedToken}`);
    const disk = JSON.parse(fs.readFileSync(proxy.authFile, "utf8"));
    assert.equal(disk.tokens.access_token, refreshedToken);
    assert.equal(disk.tokens.refresh_token, "rt-new");
    assert.equal(disk.auth_mode, "chatgpt");
    assert.ok(disk.last_refresh);
  } finally {
    await proxy.stop();
    mock.server.close();
  }
});

await test("it: terminal 400 model_not_found is forwarded without retry; in-band rate_limit retries", async () => {
  const mock = await startMock();
  const { blocks } = makeSuccessEvents({ model: "gpt-5.6-luna", text: "second try ok" });
  let mode = "400";
  mock.state.handler = (body, headers, res) => {
    if (mode === "400") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.", error: { type: "invalid_request_error", code: "model_not_found", message: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account." } }));
      return;
    }
    if (mode === "inband") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sseBlock("response.created", { sequence_number: 0, response: { id: "resp_e", object: "response", created_at: 1, status: "in_progress", model: "gpt-5.6-luna", output: [] } }));
      res.write(sseBlock("error", { code: "rate_limit_exceeded", message: "Rate limit reached, slow down", param: null, sequence_number: 1 }));
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const b of blocks) res.write(b);
    res.end();
  };
  const proxy = await startProxy(mock.port, { CODEX_PROXY_KEEPALIVE_MS: "100" });
  try {
    proxy.writeAuth(codexAuthFile({ email: "t@example.com", accountId: "acct-t" }));
    // terminal 400 non-stream
    let r = await fetch(`${proxy.base}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-6.3-astra", input: "hi", stream: false }) });
    assert.equal(r.status, 400);
    let j = await r.json();
    assert.equal(j.error.code, "model_not_found");
    assert.equal(mock.state.requests.length, 1);

    // terminal 400 stream → SSE error event
    r = await fetch(`${proxy.base}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-6.3-astra", input: "hi", stream: true }) });
    const t = await r.text();
    const ev = readSse(t);
    assert.equal(ev.at(-1).json.type, "error");
    assert.equal(ev.at(-1).json.code, "model_not_found");
    assert.equal(mock.state.requests.length, 2);

    // in-band rate limit then success
    mode = "inband";
    r = await fetch(`${proxy.base}/v1/responses`, { method: "POST", headers: { "content-type": "application/json", "x-opencode-session-id": "ses_inband" }, body: JSON.stringify({ model: "gpt-5.6-luna", input: "hi", stream: true }) });
    assert.equal(r.status, 200);
    const p = r.text().then((s) => {
      if (mode === "inband") { mode = "ok"; }
      return s;
    });
    // flip to success right after the first attempt would be consumed; set a timer fallback
    setTimeout(() => { mode = "ok"; }, 150);
    const text2 = await p;
    const evs = readSse(text2);
    assert.equal(evs.at(-1).json.type, "response.completed");
    assert.ok(evs.some((e) => e.json.type === "response.output_text.delta" && e.json.delta === "second try ok"));
    assert.ok(mock.state.requests.length >= 4);
  } finally {
    await proxy.stop();
    mock.server.close();
  }
});

await test("it: saved Fast mode requests priority on supported models across both routes", async () => {
  const mock = await startMock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-fast-"));
  const file = path.join(dir, "state.json");
  const model = "gpt-6.3-astra";
  fs.writeFileSync(file, JSON.stringify({ fastMode: true, fastModeUntil: null }));
  fs.writeFileSync(path.join(dir, ".codex-models.json"), JSON.stringify({ models: [
    { slug: model, service_tiers: [{ id: "priority" }] }, { slug: "other", priority: 1 },
  ] }));
  const proxy = await startProxy(mock.port, { CODEX_PROXY_STATE: file });
  try {
    proxy.writeAuth(codexAuthFile({ email: "fast@example.com", accountId: "acct-fast", plan: "business" }));
    mock.state.handler = (body, _, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(makeSuccessEvents({ model: body.model, text: "ok" }).blocks.join(""));
    };
    for (const [route, data] of [["responses", { input: "hi" }], ["chat/completions", { messages: [{ role: "user", content: "hi" }] }]]) {
      for (const [id, tier, expected] of [[model, undefined, "priority"], [model, "flex", "flex"], ["other", undefined, undefined]]) {
        const r = await fetch(`${proxy.base}/v1/${route}`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: id, service_tier: tier, ...data }),
        });
        assert.equal(r.status, 200, await r.text());
        const { body, headers } = mock.state.requests.at(-1);
        assert.equal(body.model, id);
        assert.equal(body.service_tier, expected);
        assert.equal(headers["x-codex-routing-hint"], `model=${id}${expected ? `;tier=${expected}` : ""}`);
      }
    }
  } finally {
    await proxy.stop();
    mock.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test("it: chat preserves incomplete reasons and maps Ultra to max", async () => {
  const mock = await startMock();
  const proxy = await startProxy(mock.port);
  try {
    proxy.writeAuth(codexAuthFile({ email: "chat@example.com", accountId: "acct-chat" }));
    for (const [reason, finish] of [["content_filter", "content_filter"], ["max_output_tokens", "length"]]) {
      mock.state.handler = (_, __, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sseBlock("response.incomplete", {
          type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason }, output: [] },
        }));
      };
      for (const stream of [false, true]) {
        const r = await fetch(`${proxy.base}/v1/chat/completions`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "gpt-5.6-luna", stream, messages: [{ role: "user", content: "hi" }], reasoning_effort: "ultra" }),
        });
        const result = stream ? readSse(await r.text()).find(c => c.json?.choices[0].finish_reason)?.json : await r.json();
        assert.equal(result.choices[0].finish_reason, finish);
        assert.equal(mock.state.requests.at(-1).body.reasoning.effort, "max");
      }
    }
  } finally {
    await proxy.stop();
    mock.server.close();
  }
});

await test("it: /v1/chat/completions stream + non-stream translation", async () => {
  const mock = await startMock();
  const { blocks } = makeSuccessEvents({
    model: "gpt-5.6-luna", text: "calling tool", reasoning: "hmm",
    toolCalls: [{ id: "fc_tc1", call_id: "call_tc1", name: "read", arguments: "{\"path\":\"x\"}" }],
    usage: { input_tokens: 20, output_tokens: 9, total_tokens: 29, input_tokens_details: { cached_tokens: 5 }, output_tokens_details: { reasoning_tokens: 3 } },
  });
  mock.state.handler = (body, headers, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const b of blocks) res.write(b);
    res.end();
  };
  const proxy = await startProxy(mock.port);
  try {
    proxy.writeAuth(codexAuthFile({ email: "chat@example.com", accountId: "acct-chat" }));
    // non-stream
    let r = await fetch(`${proxy.base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", "x-opencode-session-id": "ses_chat" },
      body: JSON.stringify({ model: "gpt-5.6-luna", stream: false, messages: [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }], reasoning_effort: "high" }),
    });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.object, "chat.completion");
    assert.equal(j.choices[0].message.content, "calling tool");
    assert.equal(j.choices[0].finish_reason, "tool_calls");
    assert.equal(j.choices[0].message.tool_calls[0].id, "call_tc1");
    assert.equal(j.choices[0].message.tool_calls[0].function.arguments, "{\"path\":\"x\"}");
    assert.equal(j.choices[0].message.reasoning_content, "hmm");
    assert.equal(j.usage.prompt_tokens, 20);
    const up = mock.state.requests[0];
    assert.equal(up.body.instructions, "be brief");
    assert.deepEqual(up.body.reasoning, { effort: "high", summary: "auto" });
    assert.deepEqual(up.body.tools, [{ type: "function", name: "read", description: "", parameters: { type: "object", properties: {} } }]);

    // stream
    r = await fetch(`${proxy.base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", "x-opencode-session-id": "ses_chat" },
      body: JSON.stringify({ model: "gpt-5.6-luna", stream: true, stream_options: { include_usage: true }, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(r.status, 200);
    const text = await r.text();
    const chunks = readSse(text);
    const jsonChunks = chunks.filter((c) => c.data !== "[DONE]").map((c) => c.json);
    assert.equal(chunks.at(-1).data, "[DONE]");
    assert.equal(jsonChunks[0].choices[0].delta.role, "assistant");
    assert.ok(jsonChunks.some((c) => c.choices[0].delta.content === "calling tool"));
    assert.ok(jsonChunks.some((c) => c.choices[0].delta.reasoning_content === "hmm"));
    assert.ok(jsonChunks.some((c) => c.choices[0].delta.tool_calls?.[0]?.function?.name === "read"));
    assert.ok(jsonChunks.some((c) => c.choices[0].delta.tool_calls?.[0]?.function?.arguments === "{\"path\":\"x\"}"));
    const final = jsonChunks.find((c) => c.choices[0].finish_reason);
    assert.equal(final.choices[0].finish_reason, "tool_calls");
    assert.equal(final.usage.prompt_tokens, 20);
    assert.equal(final.usage.completion_tokens, 9);
  } finally {
    await proxy.stop();
    mock.server.close();
  }
});

await test("it: /v1/models serves the Codex catalog; accounts endpoints pin/unpin; state persists", async () => {
  const mock = await startMock();
  const proxy = await startProxy(mock.port);
  try {
    proxy.writeAuth(codexAuthFile({ email: "m@example.com", accountId: "acct-m" }));
    const r = await fetch(`${proxy.base}/v1/models`);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.object, "list");
    assert.deepEqual(j.data.map((m) => m.id), ["gpt-5.6-luna", "gpt-6.3-astra"]);
    assert.equal(mock.state.modelRequests, 1);

    const acc = await (await fetch(`${proxy.base}/accounts`)).json();
    const id = acc.accounts[0].id;
    let p = await fetch(`${proxy.base}/accounts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pin: { session: "ses_pin", account: id } }) });
    assert.equal(p.status, 200);
    let status = await (await fetch(`${proxy.base}/status`)).json();
    assert.equal(status.pins.find((x) => x.session === "ses_pin").account, id);
    p = await fetch(`${proxy.base}/accounts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ unpin: "ses_pin" }) });
    assert.equal(p.status, 200);
    status = await (await fetch(`${proxy.base}/status`)).json();
    assert.equal(status.pins.find((x) => x.session === "ses_pin"), undefined);
  } finally {
    await proxy.stop();
    mock.server.close();
  }
});

await test("it: non-stream retries an in-band error even after output deltas", async () => {
  const mock = await startMock();
  const { blocks } = makeSuccessEvents({ model: "gpt-5.6-luna", text: "complete answer" });
  let n = 0;
  mock.state.handler = (body, headers, res) => {
    n++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (n === 1) {
      res.write(sseBlock("response.created", { sequence_number: 0, response: { id: "r1", object: "response", created_at: 1, status: "in_progress", model: "gpt-5.6-luna", output: [] } }));
      res.write(sseBlock("response.output_item.added", { sequence_number: 1, output_index: 0, item: { type: "message", id: "msg_x", role: "assistant", status: "in_progress", content: [] } }));
      res.write(sseBlock("response.output_text.delta", { sequence_number: 2, item_id: "msg_x", output_index: 0, content_index: 0, delta: "partial" }));
      res.write(sseBlock("error", { code: "server_error", message: "overloaded", sequence_number: 3 }));
      res.end();
      return;
    }
    for (const b of blocks) res.write(b);
    res.end();
  };
  const proxy = await startProxy(mock.port);
  try {
    proxy.writeAuth(codexAuthFile({ email: "ns@example.com", accountId: "acct-ns" }));
    const r = await fetch(`${proxy.base}/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json", "x-opencode-session-id": "ses_nsretry" },
      body: JSON.stringify({ model: "gpt-5.6-luna", input: "hi", stream: false }),
    });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.output[0].content[0].text, "complete answer");
    assert.equal(n, 2);
  } finally {
    await proxy.stop();
    mock.server.close();
  }
});

await test("it: post-commit stream death emits a schema-valid error event and does not retry", async () => {
  const mock = await startMock();
  mock.state.handler = (body, headers, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(sseBlock("response.created", { sequence_number: 0, response: { id: "r2", object: "response", created_at: 1, status: "in_progress", model: "gpt-5.6-luna", output: [] } }));
    res.write(sseBlock("response.output_item.added", { sequence_number: 1, output_index: 0, item: { type: "message", id: "msg_y", role: "assistant", status: "in_progress", content: [] } }));
    res.write(sseBlock("response.output_text.delta", { sequence_number: 2, item_id: "msg_y", output_index: 0, content_index: 0, delta: "half an ans" }));
    res.end();
  };
  const proxy = await startProxy(mock.port);
  try {
    proxy.writeAuth(codexAuthFile({ email: "pc@example.com", accountId: "acct-pc" }));
    const r = await fetch(`${proxy.base}/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json", "x-opencode-session-id": "ses_postcommit" },
      body: JSON.stringify({ model: "gpt-5.6-luna", input: "hi", stream: true }),
    });
    const text = await r.text();
    const events = readSse(text);
    const deltas = events.filter((e) => e.json?.type === "response.output_text.delta");
    assert.equal(deltas.length, 1);
    const err = events.at(-1).json;
    assert.equal(err.type, "error");
    assert.equal(err.code, "proxy_stream_closed_early");
    assert.equal(mock.state.requests.length, 1);
  } finally {
    await proxy.stop();
    mock.server.close();
  }
});

await test("it: fatal refresh (refresh_token_reused) marks needsLogin and returns 401", async () => {
  const mock = await startMock();
  mock.state.tokenHandler = (form, res) => {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "refresh_token_reused", error_description: "Refresh token was already used" }));
  };
  const expired = codexAuthFile({ email: "exp@example.com", accountId: "acct-exp", accessToken: fakeJwt({ exp: Math.floor(Date.now() / 1000) - 100, "https://api.openai.com/auth": { chatgpt_account_id: "acct-exp" } }), refreshToken: "rt-dead" });
  const proxy = await startProxy(mock.port);
  try {
    proxy.writeAuth(expired);
    const r = await fetch(`${proxy.base}/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-5.6-luna", input: "hi", stream: false }),
    });
    assert.equal(r.status, 401);
    const j = await r.json();
    assert.equal(j.error.type, "authentication_error");
    assert.match(j.error.message, /refresh_token_reused|refresh failed/);
    assert.equal(mock.state.tokenRequests.length, 1);
    assert.equal(mock.state.requests.length, 0);
    const st = await (await fetch(`${proxy.base}/status`)).json();
    assert.equal(st.accounts[0].needsLogin, true);
    // next request does not hammer the token endpoint again
    const r2 = await fetch(`${proxy.base}/v1/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-5.6-luna", input: "hi", stream: false }) });
    assert.ok(r2.status >= 400);
    assert.equal(mock.state.tokenRequests.length, 1);
  } finally {
    await proxy.stop();
    mock.server.close();
  }
});

await test("it: usage windows (incl. Today) carry per-model stats + /usage/series + panel series", async () => {
  const mock = await startMock();
  const { blocks } = makeSuccessEvents({ model: "gpt-5.6-luna", text: "one" });
  mock.state.handler = (body, headers, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const b of blocks) res.write(b);
    res.end();
  };
  const proxy = await startProxy(mock.port);
  try {
    proxy.writeAuth(codexAuthFile({ email: "u@example.com", accountId: "acct-u" }));
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${proxy.base}/v1/responses`, {
        method: "POST", headers: { "content-type": "application/json", "x-opencode-session-id": `ses_usage_${i}` },
        body: JSON.stringify({ model: "gpt-5.6-luna", input: "hi", stream: false }),
      });
      assert.equal(r.status, 200);
    }
    const u = await (await fetch(`${proxy.base}/usage`)).json();
    assert.equal(u.proxy, "codex-proxy");
    for (const win of ["24u", "24h", "7d", "30d", "all"]) assert.ok(u.windows[win], `window ${win}`);
    const w = u.windows["24h"];
    assert.equal(w.requests, 2);
    assert.equal(w.input, 24);
    assert.equal(w.cached, 8);
    assert.equal(w.cachedPct, 33.33);
    assert.ok(w.avgMs >= 0 && w.msSum >= 0);
    assert.ok(w.ttftN >= 2);
    assert.equal(w.perModel["gpt-5.6-luna"].requests, 2);
    assert.equal(w.perModel["gpt-5.6-luna"].cachedPct, 33.33);
    assert.equal(u.models["24h"]["gpt-5.6-luna"].requests, 2);
    assert.equal(u.windows.all.perAccount["u@example.com"].requests, 2);
    assert.equal(u.lifetime["gpt-5.6-luna"].requests, 2);
    // cost: 2 × (8 uncached*0.2 + 4 cached*0.02 + 6 output*1.2) / 1e6 = 0.00001776 → $0.000018
    assert.equal(w.cost, 0.000018);
    assert.equal(w.perModel["gpt-5.6-luna"].cost, 0.000018);
    assert.equal(w.perAccount["u@example.com"].cost, 0.000018);
    assert.equal(u.lifetime["gpt-5.6-luna"].cost, 0.000018);
    assert.ok(u.pricing["gpt-5.6-luna"].input === 0.2);

    const s = await (await fetch(`${proxy.base}/usage/series?window=24h`)).json();
    assert.equal(s.window, "24h");
    assert.equal(s.bucketMs, 3600000);
    assert.ok(Array.isArray(s.buckets) && s.buckets.length >= 24);
    assert.equal(s.buckets.reduce((n, b) => n + b.requests, 0), 2);
    assert.equal(s.buckets.reduce((n, b) => n + b.tokens, 0), 2 * (12 + 6));
    assert.equal(s.buckets.reduce((n, b) => n + b.cached, 0), 8);
    const totalByModel = s.buckets.reduce((n, b) => n + (b.byModel["gpt-5.6-luna"] || 0), 0);
    assert.equal(totalByModel, 36);
    assert.equal(+s.buckets.reduce((n, b) => n + b.cost, 0).toFixed(6), 0.000018);

    const p = await (await fetch(`${proxy.base}/usage/series?window=24h&bins=48`)).json();
    assert.equal(p.bins.length, 48);
    assert.equal(p.bins.reduce((n, b) => n + b.requests, 0), 2);
    assert.ok(p.bins.some((b) => b.model === "gpt-5.6-luna" && b.tokens === 36));
    assert.equal(+p.bins.reduce((n, b) => n + b.cost, 0).toFixed(6), 0.000018);
    const bad = await fetch(`${proxy.base}/usage/series?window=bogus&bins=48`);
    assert.equal(bad.status, 400);
  } finally {
    await proxy.stop();
    mock.server.close();
  }
});

await test("it: native OpenAI history and proxy usage agree across counters and charts without duplicates", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-native-"));
  const file = path.join(dir, "opencode.db");
  const ledger = path.join(dir, "usage.jsonl");
  const model = "gpt-6.3-astra";
  const t = Date.now() - 5000;
  const proxyLine = JSON.stringify({ t, model, input: 14, output: 20, total: 34 }) + "\n";
  fs.writeFileSync(ledger, proxyLine);
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY, type TEXT, time_created INTEGER, data TEXT)");
  const insert = db.prepare("INSERT INTO session_message VALUES (?, 'assistant', ?, ?)");
  function add(id, providerID, at = t, responseId = id, name = model) {
    insert.run(id, at, JSON.stringify({
      model: { id: name, providerID }, credentialID: "cred_test", native: { responseId },
      tokens: { input: 125, output: 9, reasoning: 61, cache: { read: 18152, write: 0 } },
      time: { firstToken: at + 100, completed: at + 1000 },
    }));
  }
  add("a", "openai");
  add("fork", "openai", t, "a");
  add("already-in-ledger", "codex");
  add("other", "other-provider");
  add("older", "openai", t - 2 * 86400_000, "older", model + "-fast");
  add("expired", "openai", t - 31 * 86400_000);
  db.close();
  const mock = await startMock();
  const proxy = await startProxy(mock.port, { CODEX_PROXY_OPENCODE_DB: file, CODEX_PROXY_USAGE_JSONL: ledger });
  try {
    const get = async (url) => (await fetch(proxy.base + url)).json();
    const [report, series, panel, status] = await Promise.all([
      get("/usage"), get("/usage/series?window=24h"), get("/usage/series?window=24h&bins=48"), get("/status"),
    ]);
    const day = report.windows["24h"];
    assert.equal(day.requests, 2);
    assert.equal(day.perModel[model].total, 18347 + 34);
    const native = day.perAccount["oc-cred_test"];
    assert.equal(native.input, 18277);
    assert.equal(native.output, 70);
    assert.equal(native.cached, 18152);
    assert.equal(native.reasoning, 61);
    assert.equal(native.ttftMs, 100);
    assert.equal(report.windows.all.requests, 3);
    assert.equal(report.lifetime[model + "-fast"].cost, native.cost);
    assert.ok(native.cost > 0);
    assert.equal(status.today.total, day.total);
    for (const bins of [series.buckets, panel.bins]) assert.equal(bins.reduce((sum, b) => sum + b.tokens, 0), day.total);
    assert.equal((await get("/usage")).windows.all.requests, 3);
    assert.equal(fs.readFileSync(ledger, "utf8"), proxyLine);
  } finally {
    await proxy.stop();
    mock.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test("it: identities — capture, switch preserves old login, import, remove", async () => {
  const mock = await startMock();
  const { blocks } = makeSuccessEvents({ model: "gpt-5.6-luna", text: "identity ok" });
  let expectedAuth = "";
  mock.state.handler = (body, headers, res) => {
    if (expectedAuth && headers.authorization !== `Bearer ${expectedAuth}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "wrong account token", type: "authentication_error" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const b of blocks) res.write(b);
    res.end();
  };
  const proxy = await startProxy(mock.port);
  try {
    const A = codexAuthFile({ email: "alpha@example.com", accountId: "acct-alpha", refreshToken: "rt-alpha" });
    const B = codexAuthFile({ email: "beta@example.com", accountId: "acct-beta", refreshToken: "rt-beta" });
    const C = codexAuthFile({ email: "gamma@example.com", accountId: "acct-gamma", refreshToken: "rt-gamma" });
    proxy.writeAuth(A);
    let accs = await (await fetch(`${proxy.base}/accounts`)).json();
    assert.equal(accs.accounts.length, 1);
    const idA = accs.accounts[0].id;
    assert.equal(accs.accounts[0].primary, true);
    assert.equal(accs.accounts[0].sourceKind, "codex-login");

    // capture: cache the live Codex login into the managed identities directory
    let r = await fetch(`${proxy.base}/accounts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ capture: true }) });
    assert.equal(r.status, 200);
    let j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.cached.length, 1);
    assert.equal(j.cached[0].id, idA);
    const identitiesDir = accs.identitiesDir;
    assert.ok(fs.existsSync(path.join(identitiesDir, j.cached[0].file)));

    // switch ~/.codex/auth.json to identity B: A must survive as a cached identity
    proxy.writeAuth(B);
    r = await fetch(`${proxy.base}/accounts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reload: true }) });
    assert.equal(r.status, 200);
    j = await r.json();
    assert.equal(j.accounts.length, 2);
    const aRow = j.accounts.find((x) => x.id === idA);
    const bRow = j.accounts.find((x) => x.id !== idA);
    assert.ok(aRow && bRow);
    assert.equal(aRow.cached, true);
    assert.equal(aRow.primary, false);
    assert.equal(aRow.sourceKind, "cached-identity");
    assert.equal(bRow.primary, true);
    assert.equal(bRow.label, "be…@example.com");
    const afterSwitch = await (await fetch(`${proxy.base}/accounts`)).json();
    assert.deepEqual(afterSwitch.counts, { total: 2, cached: 1, primary: 1, opencode: 0 });

    // the preserved identity still serves requests when pinned
    r = await fetch(`${proxy.base}/accounts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pin: { session: "ses_ident", account: idA } }) });
    assert.equal(r.status, 200);
    expectedAuth = A.tokens.access_token;
    r = await fetch(`${proxy.base}/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json", "x-opencode-session-id": "ses_ident" },
      body: JSON.stringify({ model: "gpt-5.6-luna", input: "hi", stream: false }),
    });
    assert.equal(r.status, 200);
    assert.equal(mock.state.requests.length, 1);
    assert.equal(mock.state.requests[0].headers.authorization, `Bearer ${A.tokens.access_token}`);
    const usage = await (await fetch(`${proxy.base}/usage`)).json();
    assert.equal(usage.windows.all.perAccount["alpha@example.com"].requests, 1);

    // import an external auth file (identity C) into the identity cache
    const importDir = path.join(proxy.dir, "foreign");
    fs.mkdirSync(importDir, { recursive: true });
    const cFile = path.join(importDir, "auth.json");
    fs.writeFileSync(cFile, JSON.stringify(C));
    r = await fetch(`${proxy.base}/accounts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ import: cFile }) });
    assert.equal(r.status, 200);
    j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.results[0].ok, true);
    assert.equal(j.accounts.length, 3);
    const cRow = j.accounts.find((x) => x.label === "ga…@example.com");
    assert.ok(cRow && cRow.cached === true);
    assert.equal(cRow.sourceKind, "cached-identity");

    // importing a non-auth file reports an error
    const badFile = path.join(importDir, "bad.json");
    fs.writeFileSync(badFile, JSON.stringify({ hello: "world" }));
    r = await fetch(`${proxy.base}/accounts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ import: badFile }) });
    j = await r.json();
    assert.equal(j.ok, false);
    assert.equal(j.results[0].ok, false);

    // remove cached identity A; removing the live primary is refused
    r = await fetch(`${proxy.base}/accounts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ remove: idA }) });
    assert.equal(r.status, 200);
    j = await r.json();
    assert.equal(j.accounts.length, 2);
    assert.equal(j.accounts.find((x) => x.id === idA), undefined);
    r = await fetch(`${proxy.base}/accounts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ remove: bRow.id }) });
    assert.equal(r.status, 400);
  } finally {
    await proxy.stop();
    mock.server.close();
  }
});

await test("it: POST /accounts {login:true} caches the current identity and starts codex login", async () => {
  const mock = await startMock();
  const fakeBin = process.env.ComSpec || process.env.SHELL || "/bin/true";
  const proxy = await startProxy(mock.port, { CODEX_PROXY_CODEX_BIN: fakeBin });
  try {
    const A = codexAuthFile({ email: "addme@example.com", accountId: "acct-addme", refreshToken: "rt-addme" });
    proxy.writeAuth(A);
    const accs = await (await fetch(`${proxy.base}/accounts`)).json();
    const idA = accs.accounts[0].id;
    const r = await fetch(`${proxy.base}/accounts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ login: true }) });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.started, true);
    assert.equal(j.cached.length, 1);
    assert.equal(j.cached[0].id, idA);
    assert.match(j.message, /Codex login opened|started Codex CLI login/i);
    assert.ok(fs.existsSync(path.join(accs.identitiesDir, j.cached[0].file)));
    assert.equal(j.bin, fakeBin);
  } finally {
    await proxy.stop();
    mock.server.close();
  }
});

await test("it: Set active account prefers it for new sessions and reports active flag", async () => {
  const mock = await startMock();
  const { blocks } = makeSuccessEvents({ model: "gpt-5.6-luna", text: "active ok" });
  let usedAuth = "";
  mock.state.handler = (body, headers, res) => {
    usedAuth = headers.authorization;
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const b of blocks) res.write(b);
    res.end();
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-proxy-active-"));
  const extraDir = path.join(dir, "extra");
  fs.mkdirSync(extraDir, { recursive: true });
  const A = codexAuthFile({ email: "aa@example.com", accountId: "acct-aa", refreshToken: "rt-aa", expiresInSec: 7200 });
  const B = codexAuthFile({ email: "bb@example.com", accountId: "acct-bb", refreshToken: "rt-bb", expiresInSec: 7200 });
  fs.writeFileSync(path.join(extraDir, "a.json"), JSON.stringify(A));
  fs.writeFileSync(path.join(extraDir, "b.json"), JSON.stringify(B));
  const proxy = await startProxy(mock.port, { CODEX_PROXY_AUTH_DIR: extraDir });
  try {
    let accs = await (await fetch(`${proxy.base}/accounts`)).json();
    const idA = accs.accounts.find((x) => x.source === "a.json").id;
    const idB = accs.accounts.find((x) => x.source === "b.json").id;
    let r = await fetch(`${proxy.base}/accounts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ setActive: idB }) });
    assert.equal(r.status, 200);
    let j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.active, idB);
    accs = await (await fetch(`${proxy.base}/accounts`)).json();
    assert.equal(accs.accounts.find((x) => x.id === idB).active, true);
    assert.equal(accs.accounts.find((x) => x.id === idA).active, false);
    // a brand-new session (no pin) uses the active account
    r = await fetch(`${proxy.base}/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json", "x-opencode-session-id": "ses_active_new" },
      body: JSON.stringify({ model: "gpt-5.6-luna", input: "hi", stream: false }),
    });
    assert.equal(r.status, 200);
    assert.equal(usedAuth, `Bearer ${B.tokens.access_token}`);
    const st = await (await fetch(`${proxy.base}/status`)).json();
    assert.equal(st.pins.find((p) => p.session === "ses_active_new").account, idB);
  } finally {
    await proxy.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    mock.server.close();
  }
});

await test("it: saved 99% windows show cooling and block manual activation and requests after reload", async () => {
  const mock = await startMock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-proxy-cooling-"));
  const state = path.join(dir, "state.json");
  const fiveHour = Date.now() + 3600e3;
  const weekly = Date.now() + 86400e3;
  const quotas = {
    "a@example.com": { primaryUsedPercent: 99, primaryResetAt: fiveHour, secondaryUsedPercent: 16, secondaryResetAt: weekly },
    "b@example.com": { primaryUsedPercent: 99, primaryResetAt: fiveHour, secondaryUsedPercent: 99, secondaryResetAt: weekly },
    "c@example.com": { primaryUsedPercent: 99, primaryResetAt: Date.now() - 1000, secondaryUsedPercent: 99, secondaryResetAt: weekly },
  };
  fs.writeFileSync(state, JSON.stringify({ quotas }));
  const authFiles = Object.keys(quotas).map((email) => {
    const file = path.join(dir, `${email[0]}.json`);
    fs.writeFileSync(file, JSON.stringify(codexAuthFile({ email, accountId: `acct-${email[0]}`, expiresInSec: 7200 })));
    return file;
  });
  const proxy = await startProxy(mock.port, { CODEX_PROXY_STATE: state, CODEX_PROXY_AUTH_FILES: authFiles.join(",") });
  try {
    const post = (url, body) => fetch(proxy.base + url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const { accounts } = await (await fetch(`${proxy.base}/status`)).json();
    assert.equal(accounts.length, 3);
    for (const a of accounts) {
      assert.equal(a.cooling, true);
      assert.equal(a.cooldownReason, "quota_reached");
      assert.equal(a.cooldownUntil, a.source === "a.json" ? fiveHour : weekly);
      assert.equal(a.active, false);
    }
    assert.equal((await (await post("/accounts", { setActive: accounts[0].id })).json()).error, "quota_reached");
    assert.equal((await (await post("/switch", { account: accounts[1].id })).json()).error, "quota_reached");
    assert.equal((await post("/v1/responses", { model: "gpt-5.6-luna", input: "hi", stream: false })).status, 503);
    assert.equal(mock.state.requests.length, 0);
  } finally {
    await proxy.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    mock.server.close();
  }
});

await test("it: OpenCode native limit hooks switch once, confirm activation and bound retries", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-native-"));
  try {
    await promisify(execFile)(process.execPath, [path.join(ROOT, "test", "native-limits.mjs")], {
      timeout: 15000,
      env: {
        ...process.env, HOME: dir, USERPROFILE: dir, CODEX_HOME: dir,
        CODEX_PROXY_PORT: String(await freePort()), CODEX_PROXY_AUTH_FILES: "", CODEX_PROXY_AUTH_DIR: "",
        CODEX_PROXY_ACCOUNTS_DIR: path.join(dir, "accounts"), CODEX_PROXY_NO_REGISTER: "1",
        CODEX_PROXY_OPENCODE_DB: "off", CODEX_PROXY_USAGE_URL: "off",
        CODEX_PROXY_STATE: path.join(dir, "state.json"), CODEX_PROXY_LOG: path.join(dir, "proxy.log"),
        CODEX_PROXY_USAGE_JSONL: path.join(dir, "ledger.jsonl"), CODEX_PROXY_USAGE_JSON: path.join(dir, "usage.json"),
      },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test("it: usage limit auto-switches active account + switch API", async () => {
  const mock = await startMock();
  const { blocks } = makeSuccessEvents({ model: "gpt-5.6-luna", text: "from B" });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-proxy-switch-"));
  const extraDir = path.join(dir, "extra");
  fs.mkdirSync(extraDir, { recursive: true });
  const A = codexAuthFile({ email: "aa@example.com", accountId: "acct-aa", refreshToken: "rt-aa", expiresInSec: 7200 });
  const B = codexAuthFile({ email: "bb@example.com", accountId: "acct-bb", refreshToken: "rt-bb", expiresInSec: 7200 });
  fs.writeFileSync(path.join(extraDir, "a.json"), JSON.stringify(A));
  fs.writeFileSync(path.join(extraDir, "b.json"), JSON.stringify(B));
  mock.state.handler = (body, headers, res) => {
    if (headers.authorization === `Bearer ${A.tokens.access_token}`) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "ChatGPT usage limit reached. Check ChatGPT Settings → Usage for details.", type: "invalid_request_error" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const b of blocks) res.write(b);
    res.end();
  };
  const proxy = await startProxy(mock.port, { CODEX_PROXY_AUTH_DIR: extraDir });
  try {
    const accs = await (await fetch(`${proxy.base}/accounts`)).json();
    const idA = accs.accounts.find((x) => x.source === "a.json").id;
    const idB = accs.accounts.find((x) => x.source === "b.json").id;
    const post = (pathname, body) => fetch(`${proxy.base}${pathname}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    // switch API: explicit account and next-available
    let j = await (await post("/accounts", { setActive: idA })).json();
    assert.equal(j.active, idA);
    j = await (await post("/switch", {})).json();
    assert.equal(j.ok, true);
    assert.equal(j.active, idB);
    j = await (await post("/switch", { account: idA })).json();
    assert.equal(j.active, idA);
    j = await (await post("/accounts", { switch: true })).json();
    assert.equal(j.active, idB);
    await post("/switch", { account: idA });
    // a usage-limit error (even HTTP 400 with that message) cools A, fails over
    // to B and switches the active account to B
    const r = await fetch(`${proxy.base}/v1/responses`, {
      method: "POST", headers: { "content-type": "application/json", "x-opencode-session-id": "ses_auto_switch" },
      body: JSON.stringify({ model: "gpt-5.6-luna", input: "hi", stream: false }),
    });
    assert.equal(r.status, 200);
    const out = await r.json();
    assert.equal(out.output[0].content[0].text, "from B");
    const blocked = await (await post("/switch", { account: idA })).json();
    assert.equal(blocked.ok, false);
    const st = await (await fetch(`${proxy.base}/status`)).json();
    assert.equal(st.accounts.find((x) => x.id === idB).active, true, "active switched to B");
    assert.equal(st.accounts.find((x) => x.id === idA).active, false);
    assert.equal(st.accounts.find((x) => x.id === idA).cooling, true, "A cooled");
    assert.equal(st.accounts.find((x) => x.id === idA).quota.primaryUsedPercent, 100, "A marked 100% reached");
    assert.ok(Math.abs(st.accounts.find((x) => x.id === idA).quota.primaryResetAt - Date.now() - 300_000) < 10_000);
    assert.equal(st.pins.find((p) => p.session === "ses_auto_switch").account, idB);
  } finally {
    await proxy.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    mock.server.close();
  }
});

await test("gui: Codex dashboard modules render with the proxy payload shapes", async () => {
  // gui/*.js are plain CommonJS loaded by Desktop as-is; the package itself is
  // "type": "module", so copy them to a temp dir without a package.json to require them.
  const guiSrc = path.join(ROOT, "gui");
  const guiDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-proxy-gui-"));
  for (const name of fs.readdirSync(guiSrc)) if (name.endsWith(".js")) fs.copyFileSync(path.join(guiSrc, name), path.join(guiDir, name));
  const origLoad = Module._load;
  const uiMock = { virtualList: true };
  // Hosts build a virtual list's rows themselves; the mock builds every row so the tree can be checked.
  const uiProxy = new Proxy({}, {
    get: (_t, prop) => {
      if (prop === "__esModule") return false;
      if (prop === "virtualList") return uiMock.virtualList ? (props) => ({ kind: "virtualList", args: [props, Array.from({ length: props.count || 0 }, (_, i) => props.renderRow(i))] }) : undefined;
      return (...args) => ({ kind: String(prop), args });
    },
  });
  Module._load = function (request, parent, isMain) {
    if (request === "@opencode/ui") return uiProxy;
    if (request === "@opencode/plugin") return { defineWindow: (fn) => fn };
    return origLoad.apply(this, arguments);
  };
  try {
    const req = createRequire(path.join(guiDir, "panel.js"));
    const fmt = req(path.join(guiDir, "format.js"));
    const shape = req(path.join(guiDir, "shape.js"));
    const panel = req(path.join(guiDir, "panel.js"));
    assert.equal(fmt.displayName("gpt-5.6-luna"), "GPT-5.6 Luna");
    assert.equal(fmt.displayName("gpt-6.3-astra"), "GPT-6.3 Astra");
    assert.equal(fmt.displayName("gpt-6.3-astra-fast"), "GPT-6.3 Astra Fast");
    assert.equal(fmt.displayName("codex-auto-review"), "Codex Auto Review");
    assert.equal(fmt.familyOf("gpt-5.6-luna"), "luna");
    assert.equal(fmt.familyOf("gpt-5.6-sol"), "sol");
    assert.equal(fmt.familyOf("gpt-6.3-astra"), "astra");
    assert.equal(fmt.familyOf("gpt-6.1-terra"), "terra");

    const now = Date.now();
    assert.equal(fmt.fmtCost(0), "~0$");
    assert.equal(fmt.fmtCost(0.004), "<0.01$");
    assert.equal(fmt.fmtCost(168), "~168$");
    assert.equal(fmt.fmtCost(1.864), "~1.86$");
    assert.equal(fmt.fmtCost(1234.5), "~1,234.50$");
    const usage = {
      windows: {
        "24h": {
          requests: 3, input: 30000, output: 100, reasoning: 20, cached: 24000, cachedPct: 80, avgMs: 1500, ttftMs: 400, ttftN: 3, cost: 1.23,
          perModel: {
            "gpt-5.6-luna": { requests: 2, input: 20000, output: 60, reasoning: 10, cached: 16000, cachedPct: 80, avgMs: 1200, ttftMs: 300, ttftN: 2, cost: 0.5 },
            "gpt-5.6-sol": { requests: 1, input: 10000, output: 40, reasoning: 10, cached: 8000, cachedPct: 80, avgMs: 2100, ttftMs: 600, ttftN: 1, cost: 0.73 },
          },
          perAccount: {},
        },
      },
      models: {},
      lifetime: {},
    };
    const series = { window: "24h", bins: Array.from({ length: 48 }, (_, i) => ({ start: now - (48 - i) * 1800000, end: now - (47 - i) * 1800000, requests: i === 40 || i === 46 ? 1 : 0, tokens: i === 40 ? 15000 : i === 46 ? 10000 : 0, input: 0, output: 0, cached: 0, cost: i === 40 ? 0.4 : i === 46 ? 0.83 : 0, model: i === 40 ? "gpt-5.6-luna" : i === 46 ? "gpt-5.6-sol" : null })) };
    const status = {
      accounts: [
        { id: "acc-1", label: "alice@example.com", plan: "team", source: "auth.json", sourceKind: "codex-login", primary: true, cached: false, active: true, needsLogin: false, cooling: false, quota: { primaryUsedPercent: 12, secondaryUsedPercent: 44, primaryResetAt: now + 3600e3, secondaryResetAt: now + 86400e3 }, liveSessions: 1, cooldownUntil: 0 },
        { id: "acc-2", label: "bob@example.com", plan: "plus", source: "codex-work-acc-2.json", sourceKind: "cached-identity", primary: false, cached: true, needsLogin: false, cooling: true, cooldownUntil: now + 600e3, quota: { primaryUsedPercent: 100, secondaryUsedPercent: 90 }, liveSessions: 0 },
      ],
      recentErrors: [{ at: now - 5000, kind: "upstream", status: 429, model: "gpt-5.6-luna", detail: "usage_limit_reached The usage limit has been reached" }],
    };
    const v = shape.buildView({ usage, status, series, win: "24h", timeMode: "tokens", cols: 36, now });
    assert.equal(v.rows.length, 2);
    assert.equal(v.rows[0].name, "GPT-5.6 Luna");
    assert.ok(Math.abs(v.rows[0].share - 0.666) < 0.01);
    // cost is carried through totals, model rows and the series strip
    assert.equal(v.totals.cost, 1.23);
    assert.equal(v.rows[0].cost, 0.5);
    assert.equal(v.rows[1].cost, 0.73);
    const costView = shape.buildView({ usage, status, series, win: "24h", timeMode: "cost", cols: 36, now });
    assert.equal(costView.bins.available, true);
    assert.equal(costView.bins.rightText, "total ~1.23$");
    assert.equal(costView.bins.midText, "peak ~0.83$");
    assert.equal(v.accounts.length, 2);
    assert.equal(v.accounts[0].primaryUsed, 12);
    assert.equal(v.accounts[1].cached, true);
    // Prism-style quota usage bars: both Codex windows become bar rows with reset countdowns
    assert.equal(v.accounts[0].windows.length, 2);
    assert.equal(v.accounts[0].windows[0].label, "5-hour");
    assert.equal(v.accounts[0].windows[0].pct, 12);
    assert.ok(v.accounts[0].windows[0].resetSec > 3500 && v.accounts[0].windows[0].resetSec <= 3600);
    assert.equal(v.accounts[0].windows[1].label, "Weekly");
    assert.equal(v.accounts[0].windows[1].pct, 44);
    assert.equal(v.accounts[1].windows[0].pct, 100);
    // Both averages include the cooling account; the ring shows the higher one.
    assert.equal(v.hero.pct, 67);
    assert.equal(v.hero.window, "week");
    assert.equal(v.hero.label, "Weekly");
    assert.ok(v.hero.resetSec > 86000);
    // the 5-hour and weekly windows are exposed as their own top-of-tab blocks
    assert.equal(v.quotaBlocks.length, 2);
    assert.equal(v.quotaBlocks[0].id, "fiveHour");
    assert.equal(v.quotaBlocks[0].label, "5-hour");
    assert.equal(v.quotaBlocks[0].pct, 56);
    assert.equal(v.quotaBlocks[1].id, "week");
    assert.equal(v.quotaBlocks[1].label, "Weekly");
    assert.equal(v.quotaBlocks[1].pct, 67);
    assert.deepEqual(v.quotaBlocks.map(w => w.count), [2, 2]);
    assert.equal(v.activeAccount, "acc1");
    assert.ok(!JSON.stringify(v.quotaBlocks).includes("@"));
    // window labels follow the upstream window-minutes headers when present
    const custom = shape.buildView({ usage, status: { accounts: [{ id: "x", label: "x", primary: true, quota: { primaryUsedPercent: 5, primaryWindowMinutes: 300, secondaryUsedPercent: 60, secondaryWindowMinutes: 10080 } }] }, series: null, win: "24h", timeMode: "tokens", cols: 36, now });
    assert.deepEqual(custom.accounts[0].windows.map((w) => w.label), ["5-hour", "Weekly"]);
    assert.equal(custom.hero.pct, 60);
    // Unconfirmed token-sharing accounts (no Codex login) show the unavailable
    // message instead of 5h/Weekly quota, plus a Codex login button and local data.
    const unconfirmedStatus = { accounts: [{ id: "oc-1", label: "ca…@example.com", email: "carol@example.com", fullLabel: "carol@example.com", plan: "team", source: "opencode oauth", sourceKind: "opencode-oauth", primary: false, cached: false, active: true, opencode: true, confirmed: false, needsLogin: false, cooling: false, quota: null, localUsage: { tokens5h: 12000, requests5h: 2, tokens7d: 50000, requests7d: 5 } }], recentErrors: [] };
    const uv = shape.buildView({ usage, status: unconfirmedStatus, series: null, win: "24h", timeMode: "tokens", cols: 36, now });
    assert.equal(uv.accounts[0].confirmed, false);
    assert.equal(uv.accounts[0].windows[0].pct, null);
    assert.equal(uv.accounts[0].windows[0].tokens, 12000);
    assert.equal(uv.quotaUnavailable, true);
    assert.equal(uv.quotaBlocks.length, 0);
    assert.equal(uv.hero.pct, null);
    const mixed = { accounts: [
      { ...status.accounts[0], active: false },
      status.accounts[1],
      { id: "partial", quota: { primaryUsedPercent: 0, secondaryUsedPercent: "unknown" } },
      unconfirmedStatus.accounts[0],
      { id: "weekly", quota: { secondaryUsedPercent: 16, secondaryResetAt: now + 900e3 } },
    ] };
    const combined = shape.buildView({ status: mixed, now });
    assert.equal(combined.activeAccount, "acc4");
    assert.deepEqual(combined.quotaBlocks.map(w => [w.count, w.pct, w.resetSec]), [[3, 112 / 3, 3600], [3, 50, 900]]);
    const switched = shape.buildView({ status: { accounts: mixed.accounts.map((a, i) => ({ ...a, active: i === 2 })) }, now });
    assert.equal(switched.activeAccount, "acc3");
    assert.deepEqual(switched.quotaBlocks, combined.quotaBlocks);
    const partial = shape.buildView({ status: { accounts: [mixed.accounts[2]] }, now });
    assert.equal(partial.activeAccount, null);
    assert.deepEqual(partial.quotaBlocks.map(w => w.pct), [0, null]);
    assert.equal(partial.hero.pct, 0);
    assert.equal(v.errors.length, 1);
    assert.equal(v.bins.available, true);
    assert.equal(v.bins.list.length, 36);
    const envFor = (state, dark) => ({
      state: { status: "ready", win: "24h", timeMode: "tokens", selected: null, focus: null, showAll: false, accountsEdit: true, usage, statusReport: status, series, seriesWindow: "24h", seriesMissing: false, rev: 1, updated: now, active: true, closed: false, ...state },
      Theme: { Current: () => ({ id: "t" }), IsDark: () => dark, Resolve: (n) => ({ "bg-base": "#111111", "surface-1": "#1a1a1a", "surface-2": "#222222", "surface-3": "#333333", "text-chrome": "#ffffff", "text-muted": "#bbbbbb", "text-faint": "#888888", "avatar-cyan": "#00aaaa", "avatar-blue": "#3366ff", "avatar-pink": "#ff66aa", "status-success": "#33cc66", "status-info": "#3399ff", "icon-weak": "#aaaaaa" }[n] || "#888888") },
      refresh() {}, reload() {}, onRender() {},
    });
    const view = { Memo: (_k, _ver, fn) => fn(), Handler: (fn) => fn };
    const versions = new Set();
    const resizeView = { ...view, Memo: (_, version, build) => { versions.add(version); return build(); } };
    const resizeEnv = envFor({ statusReport: { ...status, recentErrors: [] } }, true);
    for (const height of [950, 410]) {
      const tab = panel.render(resizeEnv, resizeView, { width: 540, height, active: true });
      const scroll = tab.args[1][0];
      assert.equal(scroll.args[0].scrollY, true);
      const [body, sections] = scroll.args[1][0].args;
      assert.equal(body.minH, height - tab.args[0].pt);
      assert.equal(body.shrink, false);
      assert.equal(body.justify, "between");
      assert.equal(body.gap, 9);
      assert.deepEqual(sections.map(s => s.args[0].key), ["sec-overview", "sec-tiles", "sec-time", "sec-models", "sec-accounts"]);
      assert.deepEqual(sections[0].args[1].map(s => s.args[0].key), ["codex-head", "codex-rail", "quota-blocks"]);
    }
    assert.equal(versions.size, 2, "recompute spacing when only panel height changes");
    const smallUsage = { windows: { "24h": { perModel: {
      "gpt-6.3-astra": { input: 167000000 },
      "gpt-5.6-luna-fast": { input: 402000 },
      "gpt-5.6-luna": { output: 43000 },
      "empty": { requests: 1 },
    } } } };
    const smallView = shape.buildView({ usage: smallUsage });
    assert.deepEqual(smallView.tileItems.map(t => t.id), ["gpt-6.3-astra", "gpt-5.6-luna-fast", "gpt-5.6-luna"]);
    assert.equal(smallView.tileItems.reduce((sum, t) => sum + t.value, 0), 167445000);
    const smallPage = JSON.stringify(panel.render(envFor({ usage: smallUsage }, true), view, { width: 540, active: true }));
    assert.ok(smallPage.includes('"tile-gpt-5.6-luna-fast"') && smallPage.includes('"tile-gpt-5.6-luna"'));
    assert.match(smallPage, /402k tokens \(0\.2%\)/);
    assert.match(smallPage, /43k tokens \(<0\.1%\)/);
    assert.match(smallPage, /167M tokens \(99\.7%\)/);
    const pairUsage = { windows: { "24h": { perModel: {
      "gpt-6.3-astra": { input: 73000 },
      "gpt-6.3-astra-fast": { input: 27000 },
    } } } };
    const pairView = shape.buildView({ usage: pairUsage });
    assert.deepEqual(pairView.tileItems.map(t => t.share), [0.73, 0.27]);
    assert.equal(pairView.rows.length, 2);
    for (const width of [320, 474, 770]) {
      const tiles = [];
      const tree = JSON.stringify(panel.render(envFor({ usage: pairUsage }, true), view, { width, active: true }), (_, node) => {
        if (node?.kind === "box" && node.args[0].key?.startsWith("tile-")) tiles.push(node.args[0]);
        if (node?.args?.[0]?.key === "codex-head") {
          const [props, groups] = node.args;
          assert.equal(node.kind, "row");
          assert.equal(props.wrap, true);
          assert.equal(props.gap, 4);
          assert.deepEqual(groups.map(group => group.args[0].shrink), [false, false]);
        }
        return node;
      });
      assert.equal(tiles.length, 2);
      assert.ok(Math.abs(tiles[0].w - tiles[1].w) <= 1);
      assert.equal(tiles[1].pin.left, tiles[0].w);
      assert.match(tiles[0].help, /73k tokens \(73%\)/);
      assert.match(tiles[1].help, /27k tokens \(27%\)/);
      assert.ok(tree.includes("GPT-6.3 Astra Fast"));
    }
    for (const [count, width, expected] of [[1, 474, [1]], [3, 474, [3]], [4, 520, [4]], [5, 600, [3, 2]], [3, 320, [2, 1]]]) {
      const perModel = Object.fromEntries(Array.from({ length: count }, (_, i) => [`model-${i}`, { input: 100 * (i + 1) }]));
      const grid = panel.render(envFor({ usage: { windows: { "24h": { perModel } } } }, true), view, { width, active: true });
      const rows = new Map();
      let tray;
      JSON.stringify(grid, (_, node) => {
        if (node?.kind === "frame" && node.args[0].key === "codex-map") tray = node.args[0];
        if (node?.kind === "box" && node.args[0].key?.startsWith("tile-")) {
          const t = node.args[0];
          if (!rows.has(t.pin.top)) rows.set(t.pin.top, []);
          rows.get(t.pin.top).push(t.w);
        }
        return node;
      });
      assert.deepEqual([...rows.values()].map(row => row.length), expected);
      assert.equal(tray.h, 42 * expected.length);
      for (const widths of rows.values()) {
        assert.ok(Math.max(...widths) - Math.min(...widths) <= 1);
        assert.equal(widths.reduce((sum, w) => sum + w, 0), tray.w);
      }
    }
    for (const width of [320, 440, 600]) {
      const out = panel.render(envFor({}, width !== 600), view, { width, active: true });
      assert.ok(out && out.kind === "col");
    }
    // Top: 5-hour + Weekly blocks above "Tokens by model"; bottom: Accounts last after Recent errors
    const rendered = JSON.stringify(panel.render(envFor({}, true), view, { width: 440, active: true }));
    const iQuota = rendered.indexOf('"quota-blocks"');
    const iTiles = rendered.indexOf('"sec-tiles"');
    const iModels = rendered.indexOf('"sec-models"');
    const iErrors = rendered.indexOf('"sec-errors"');
    const iAccounts = rendered.indexOf('"sec-accounts"');
    assert.ok(iQuota > 0 && iTiles > iQuota, `quota blocks must sit above Tokens by model: quota=${iQuota} tiles=${iTiles}`);
    assert.ok(iModels > 0 && iErrors > iModels && iAccounts > iErrors, `section order models=${iModels} errors=${iErrors} accounts=${iAccounts}`);
    assert.ok(rendered.includes('"quota-block-fiveHour"') && rendered.includes('"quota-block-week"'), "both windows in the combined card");
    assert.ok(rendered.includes("Accounts (2), active:") && rendered.includes('"#1"') && rendered.includes("2 accounts · next reset in"));
    assert.ok(rendered.includes('"weight":"bold"') && !rendered.includes("2 identities"));
    const renderedMixed = JSON.stringify(panel.render(envFor({ statusReport: mixed }, true), view, { width: 320, active: true }));
    assert.ok(renderedMixed.includes("Accounts (5), active:") && renderedMixed.includes('"#4"') && renderedMixed.includes("3 of 5 accounts"));
    assert.ok(!renderedMixed.includes('"quota-unavailable"'));
    assert.ok(rendered.includes("~1.23$") && !rendered.includes(" est."), "compact estimated costs");
    assert.ok(rendered.includes('"30k\u2009𝐓"') && rendered.includes('"80%\u2009ℂ"'), "compact header labels");
    assert.ok(rendered.includes('"accounts-add"') && rendered.includes("Add account"), "Add account button");
    // Outside edit mode the account controls stay hidden.
    const renderedView = JSON.stringify(panel.render(envFor({ accountsEdit: false }, true), view, { width: 440, active: true }));
    assert.ok(!renderedView.includes('"accounts-add"') && !renderedView.includes('"account-logout-acc-1"') && !renderedView.includes('"account-set-active-acc-2"'), "account controls hidden until Edit");
    assert.ok(renderedView.includes('"accounts-edit"') && renderedView.includes('"account-active-acc-1"'), `Edit toggle and the active marker stay visible: edit=${renderedView.includes('"accounts-edit"')} active=${renderedView.includes('"account-active-acc-1"')} acc1=${renderedView.indexOf("[acc1]")}`);
    const promoEnv = envFor({ statusReport: { ...status, fastMode: false, fastModels: ["gpt-6.3-astra"], fastPromoUntil: new Date(2027, 0, 1).getTime() } }, true);
    let promoClick;
    promoEnv.setFastMode = (...args) => { promoClick = args; };
    JSON.stringify(panel.render(promoEnv, view, { width: 440, active: true }), (_, node) => {
      if (node?.key === "fast-mode") {
        assert.match(node.help, /Standard quota through Dec 31/);
        node.onPress();
      }
      return node;
    });
    assert.deepEqual(promoClick, [true, true]);
    assert.ok(rendered.includes('"account-active-acc-1"'), "active badge");
    assert.match(rendered, /cooling \d/, "cooling countdown");
    assert.ok(rendered.includes('"account-cooling-acc-2"') && rendered.includes("Set active becomes available in"), "disabled Set active explains cooldown");
    assert.ok(!rendered.includes('"account-set-active-acc-2"'), "cooling account cannot be activated");
    const ready = { ...status, accounts: status.accounts.map((a) => ({ ...a, cooling: false, cooldownUntil: 0, quota: null })) };
    const renderedReady = JSON.stringify(panel.render(envFor({ statusReport: ready }, true), view, { width: 440, active: true }));
    assert.ok(renderedReady.includes('"account-set-active-acc-2"'), "Set active returns after reset");
    assert.ok(rendered.includes('"account-bar-5h-acc-1"') && rendered.includes('"account-bar-wk-acc-1"'), "small 5h + weekly bars inside each account");
    assert.ok(rendered.includes('"account-logout-acc-1"'), "Logout button per account");
    const renderedU = JSON.stringify(panel.render(envFor({ statusReport: unconfirmedStatus }, true), view, { width: 440, active: true }));
    assert.ok(renderedU.includes('"quota-unavailable"') && renderedU.includes("Usage not visible until ChatGPT sign-in"), "unconfirmed quota message");
    assert.ok(renderedU.includes('"30k\u2009𝐓"') && renderedU.includes('"80%\u2009ℂ"'), "compact header without quota");
    assert.ok(renderedU.includes('"account-codex-login-oc-1"') && renderedU.includes("ChatGPT login") && !renderedU.includes("Codex login"), "ChatGPT login button for unconfirmed account");
    assert.ok(renderedU.includes("local 12k 5h") && renderedU.includes("50k 7d"), "local usage shown for unconfirmed account");
    // A cookie from a signed-in chatgpt.com tab is the second way to read usage.
    assert.ok(renderedU.includes('"account-cookie-oc-1"') && renderedU.includes('"Use a browser cookie"'), "Cookie button for an unconfirmed account");
    assert.ok(renderedU.includes("carol@example.com"), "hover help shows the full email");
    // ChatGPT Business is reported as plan_type "team" by OpenAI; display it as
    // "business", and tag OpenCode OAuth accounts as "oauth".
    assert.equal(v.accounts[0].plan, "business");
    assert.equal(uv.accounts[0].plan, "business");
    assert.ok(renderedU.includes("business · oauth · unconfirmed"), "unconfirmed OpenCode account shows business · oauth");
    const confirmedOAuthStatus = { accounts: [{ id: "oc-2", label: "da…@example.com", email: "dave@example.com", fullLabel: "dave@example.com", plan: "team", source: "opencode oauth", sourceKind: "opencode-oauth", primary: false, cached: false, active: true, opencode: true, confirmed: true, needsLogin: false, cooling: false, quota: { primaryUsedPercent: 10, secondaryUsedPercent: 20 }, localUsage: { tokens5h: 0, requests5h: 0, tokens7d: 0, requests7d: 0 } }], recentErrors: [] };
    const renderedOC = JSON.stringify(panel.render(envFor({ statusReport: confirmedOAuthStatus }, true), view, { width: 440, active: true }));
    assert.ok(renderedOC.includes("business · oauth · active"), "active OAuth account is not labeled idle");
    assert.ok(!renderedOC.includes('"account-cookie-oc-2"'), "no Cookie button for an account that reads usage");
    // The button returns only once the saved token has expired.
    const cookieAccount = { ...confirmedOAuthStatus.accounts[0], browserCookie: true, browserExpiresAt: now + 10 * 86400_000 };
    const renderedCK = JSON.stringify(panel.render(envFor({ statusReport: { accounts: [cookieAccount], recentErrors: [] } }, true), view, { width: 440, active: true }));
    assert.ok(!renderedCK.includes('"account-cookie-oc-2"'), "no Cookie button while the saved token is valid");
    const renderedCX = JSON.stringify(panel.render(envFor({ statusReport: { accounts: [{ ...cookieAccount, browserExpiresAt: now - 1000 }], recentErrors: [] } }, true), view, { width: 440, active: true }));
    assert.ok(renderedCX.includes('"account-cookie-oc-2"') && renderedCX.includes('"Update browser cookie"'), "expired cookie can be replaced");
    // A temporary RPC outage must not remove the last quota or account list.
    const init = req(path.join(guiDir, "init.js"));
    let panelDef, offline = false, finish;
    let fastMode = false;
    const fastChanges = [];
    const server = { RpcAsync: async (_, name, input) => {
      if (offline) throw new Error("temporarily unavailable");
      if (name === "status") return { ok: true, json: { output: { ...status, fastMode, fastModels: ["gpt-6.3-astra"] } } };
      if (name === "setFastMode") {
        fastChanges.push(input);
        fastMode = input.enabled;
        return { ok: true, json: { output: { ok: true, fastMode } } };
      }
      return { ok: true, json: { output: { status, usage, series }[name] } };
    } };
    init({
      GetService: name => name === "Server" ? server : name === "Theme" ? envFor({}, true).Theme : null,
      CreateSignal: () => ({ Fire: () => finish() }), BindHotState() {}, AddCommand() {},
      AddPanel: def => { panelDef = def; },
    });
    try {
      for (const failedRefresh of [false, true]) {
        offline = failedRefresh;
        const refreshed = new Promise(resolve => { finish = resolve; });
        panelDef.render(view, { width: 440, active: true });
        await refreshed;
        const page = JSON.stringify(panelDef.render(view, { width: 440, active: true }));
        assert.ok(page.includes("100%") && !page.includes('"account-logout-acc-1"'), "quota stays and account controls wait for Edit");
        assert.equal(page.includes("Showing last available data"), offline);
        if (!offline) {
          const button = (key = "fast-mode") => {
            let props;
            JSON.stringify(panelDef.render(view, { width: 320, active: true }), (_, node) => {
              if (node?.key === key) props = node;
              return node;
            });
            return props;
          };
          assert.match(button().help, /2×.*2\.5×/);
          assert.equal(button().label, "Fast: Off");
          await button().onPress();
          const warning = JSON.stringify(panelDef.render(view, { width: 320, active: true }));
          assert.match(warning, /2× the included quota.*2\.5×.*Enable Fast across all sessions\?/);
          await button().onPress();
          const staleConfirm = button("fast-confirm");
          await button("fast-cancel").onPress();
          assert.equal(button("fast-confirm"), undefined);
          await staleConfirm.onPress();
          assert.deepEqual(fastChanges, []);
          await button().onPress();
          await button("fast-confirm").onPress();
          assert.deepEqual(fastChanges, [{ enabled: true, allowExtraUsage: true }]);
          assert.equal(fastMode, true);
          assert.equal(button().label, "Fast: On");
          await button().onPress();
          assert.equal(fastMode, false);
          assert.equal(button().label, "Fast: Off");
        }
        panelDef.onClose();
      }
    } finally { panelDef.onClose(); }
    // Buttons are centered beside the entire label-and-quota column.
    const inlineLabels = [];
    const accountRows = [];
    JSON.parse(renderedReady, (_, node) => {
      if (node?.kind === "row" && /^\[acc\d+\]$/.test(node.args[1]?.[0]?.args?.[0])) {
        const [label, status] = node.args[1];
        inlineLabels.push([label.args[0], label.args[1].weight, status.args[0]]);
      }
      if (node?.kind === "row" && node.args[0].key === "account-acc-2") {
        assert.equal(node.args[0].align, "center");
        accountRows.push(node.args[1].map(child => child.args[0].key));
      }
      if (node?.kind === "row" && node.args[0].key === "account-bars-acc-2") {
        for (const bar of node.args[1]) assert.ok(!bar.args[0].grow);
      }
      return node;
    });
    assert.deepEqual(inlineLabels, [
      ["[acc1]", "semibold", "business · live · 1 live"],
      ["[acc2]", "regular", "plus · cached · idle"],
    ]);
    assert.deepEqual(accountRows, [["account-details-acc-2", "account-actions-acc-2"]]);
    // Long account lists scroll inside the Accounts card, capped at about six
    // rows, while the heading and toolbar stay outside the scroll.
    const manyAccounts = Array.from({ length: 6 }, (_, i) => ({
      id: `acc-${i + 1}`,
      label: `user${i + 1}@example.com`,
      plan: "plus",
      source: i === 0 ? "auth.json" : `user${i + 1}.json`,
      sourceKind: i === 0 ? "codex-login" : "cached-identity",
      primary: i === 0,
      cached: i > 0,
      active: i === 0,
      needsLogin: false,
      cooling: false,
      quota: { primaryUsedPercent: 10 + i, secondaryUsedPercent: 20 + i, primaryResetAt: now + 3600e3, secondaryResetAt: now + 86400e3 },
      liveSessions: 0,
      cooldownUntil: 0,
    }));
    const accountListOf = (width, report) => {
      const tree = panel.render(envFor({ statusReport: report }, true), view, { width, active: true });
      const info = { scroll: null, count: 0, toolbar: [], inside: [], kinds: [] };
      const visit = (node, inScroll) => {
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node)) { for (const child of node) visit(child, inScroll); return; }
        const props = node.kind ? ((node.args && node.args[0]) || {}) : null;
        const isAccountScroll = props && props.key === "accounts-scroll";
        if (isAccountScroll) { info.scroll = props; info.count++; info.kinds.push(node.kind); }
        if (props && ["hdr-accounts", "fast-mode", "accounts-add"].includes(props.key)) info.toolbar.push([props.key, inScroll]);
        if (inScroll && props && props.key) info.inside.push(props.key);
        const children = node.kind && Array.isArray(node.args && node.args[1]) ? node.args[1] : [];
        for (const child of children) visit(child, inScroll || isAccountScroll);
      };
      visit(tree, false);
      return info;
    };
    const manyStatus = { ...status, accounts: manyAccounts };
    const wideList = accountListOf(440, manyStatus);
    assert.ok(wideList.scroll, "Accounts list has its own native scroll container");
    assert.equal(wideList.count, 1);
    assert.equal(wideList.kinds[0], "virtualList", "the host list scrolls with the wheel");
    assert.equal(wideList.scroll.key, "accounts-scroll");
    assert.equal(wideList.scroll.count, 6);
    assert.equal(typeof wideList.scroll.renderRow, "function");
    assert.equal(wideList.scroll.w, "full");
    assert.equal(wideList.scroll.minH, 0);
    assert.equal(wideList.scroll.maxH, 6 * 49 + 5 * 0.5);
    assert.deepEqual(wideList.toolbar, [["hdr-accounts", false], ["fast-mode", false], ["accounts-add", false]]);
    for (let i = 1; i <= 6; i++) assert.ok(wideList.inside.includes(`account-acc-${i}`));
    // A host without the native list shows every row and lets the page scroll.
    uiMock.virtualList = false;
    try {
      const plain = accountListOf(440, manyStatus);
      assert.equal(plain.kinds[0], "col");
      assert.equal(plain.scroll.maxH, undefined, "no clipping without a native list");
      for (let i = 1; i <= 6; i++) assert.ok(plain.inside.includes(`account-acc-${i}`));
    } finally {
      uiMock.virtualList = true;
    }
    const shortList = accountListOf(440, { ...status, accounts: status.accounts.slice(0, 2) });
    assert.equal(shortList.scroll.key, "accounts-scroll");
    assert.equal(shortList.scroll.count, 2);
    assert.equal(shortList.scroll.maxH, 2 * 49 + 0.5);
    assert.ok(shortList.inside.includes("account-acc-2"));
    const emptyList = accountListOf(440, { ...status, accounts: [] });
    assert.equal(emptyList.scroll.key, "accounts-scroll");
    assert.equal(emptyList.scroll.maxH, 28);
    assert.ok(emptyList.inside.includes("accounts-none"));
    const narrowList = accountListOf(320, manyStatus);
    assert.equal(narrowList.scroll.key, "accounts-scroll");
    assert.equal(narrowList.scroll.maxH, 6 * 72 + 5 * 0.5);
    assert.deepEqual(narrowList.toolbar, [["hdr-accounts", false], ["fast-mode", false], ["accounts-add", false]]);
    assert.ok(narrowList.inside.includes("account-acc-6"));
    const narrowShort = accountListOf(320, { ...status, accounts: status.accounts.slice(0, 1) });
    assert.equal(narrowShort.scroll.key, "accounts-scroll");
    assert.equal(narrowShort.scroll.maxH, 72);
    const narrowUnconfirmed = accountListOf(320, { ...unconfirmedStatus, accounts: [unconfirmedStatus.accounts[0]] });
    assert.equal(narrowUnconfirmed.scroll.key, "accounts-scroll");
    assert.equal(narrowUnconfirmed.scroll.maxH, 85);
    assert.ok(rendered.includes('"[acc1]"') && rendered.includes('"[acc2]"'));
    assert.ok(!rendered.includes('"text","args":["acc1"'));
    assert.equal(v.accounts[0].active, true);
    // Days left on the plan's offer follow the status word; under three days they stand out.
    const renderOffer = (offer) => JSON.stringify(panel.render(envFor({ statusReport: { accounts: [{ ...status.accounts[0], offer }], recentErrors: [] } }, true), view, { width: 440, active: true }));
    // A half hour of slack keeps the rounded days stable while the test runs.
    const renderedOffer = renderOffer({ endsAt: now + 29 * 86400e3 + 4 * 3600e3 + 1800e3, isTrial: false });
    assert.ok(/· ends in 29d \d+h/.test(renderedOffer) && !renderedOffer.includes("plan ends"), "offer days shown after the status word");
    const renderedSoon = renderOffer({ endsAt: now + 2 * 86400e3 + 3600e3, isTrial: true });
    assert.ok(/· ends in [12]d \d+h/.test(renderedSoon), "trial days shown");
    assert.equal((renderedSoon.match(/"color":"status-warning"/g) || []).length, (renderedOffer.match(/"color":"status-warning"/g) || []).length + 1, "an offer ending soon stands out");
    assert.ok(!renderOffer({ endsAt: now - 1000, isTrial: true }).includes("ends in"), "an ended offer is not shown");
    // selected row + requests/cost modes + empty state + loading/error states
    panel.render(envFor({ selected: "gpt-5.6-luna", timeMode: "requests" }, true), view, { width: 440, active: true });
    panel.render(envFor({ selected: "gpt-5.6-luna", timeMode: "cost" }, true), view, { width: 440, active: true });
    const emptyUsage = { windows: { "24h": { requests: 0, perModel: {} } } };
    panel.render(envFor({ usage: emptyUsage, statusReport: { accounts: [], recentErrors: [] }, series: null }, false), view, { width: 440, active: true });
    for (const st of ["loading", "error"]) {
      const e = envFor({ status: st, error: "boom" }, true);
      panel.render(e, view, { width: 440, active: true });
    }
  } finally {
    Module._load = origLoad;
    try { fs.rmSync(guiDir, { recursive: true, force: true }); } catch {}
  }
});

// ---------------------------------------------------------------------------
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  for (const f of failures) console.log(`- ${f.name}: ${f.error?.message || f.error}`);
  process.exit(1);
}
process.exit(0);
