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
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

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
  const f401 = T.classifyHttpFailure(401, "{\"error\":{\"message\":\"bad token\"}}", {});
  assert.equal(f401.unauthorized, true);
  const f429 = T.classifyHttpFailure(429, "{\"error\":{\"type\":\"usage_limit_reached\",\"message\":\"limit\",\"resets_in_seconds\":30}}", {});
  assert.equal(f429.rateLimited, true);
  assert.ok(f429.cooldownUntil > Date.now() + 20_000);
  const f429r = T.classifyHttpFailure(429, "{}", { "retry-after": "12" });
  assert.ok(f429r.cooldownUntil > Date.now() + 8_000);
  const f400 = T.classifyHttpFailure(400, "{\"detail\":\"The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.\",\"error\":{\"type\":\"invalid_request_error\",\"code\":\"model_not_found\",\"message\":\"not supported\"}}", {});
  assert.equal(f400.terminal, true); assert.equal(f400.code, "model_not_found");
  const f503 = T.classifyHttpFailure(503, "down", {});
  assert.equal(f503.retryable, true);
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
    handler: null, // (body, headers, res, reqInfo) => void|Promise
    tokenHandler: null, // (form, res) => void
    modelRequests: 0,
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const text = Buffer.concat(chunks).toString("utf8");
    const headers = req.headers;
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
    assert.equal(sb.cooling, false);
    const pin = st.pins.find((p) => p.session === "ses_failover");
    assert.equal(pin.account, idB);
  } finally {
    await proxy.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    mock.server.close();
  }
});

await test("it: 401 triggers OAuth refresh, updates auth.json, retries same account", async () => {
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

// ---------------------------------------------------------------------------
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  for (const f of failures) console.log(`- ${f.name}: ${f.error?.message || f.error}`);
  process.exit(1);
}
process.exit(0);
