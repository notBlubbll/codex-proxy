// Invoked in an isolated child by run-tests.mjs. Exercise the public plugin
// setup/cleanup with OpenCode's hook and event interfaces and fake identities.
import assert from "node:assert/strict";
import fs from "node:fs";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import plugin, { __test } from "../index.js";

const file = process.env.CODEX_PROXY_STATE;
assert.ok(file && process.env.CODEX_PROXY_OPENCODE_DB === "off");
globalThis.fetch = async () => Response.json({ models: [] });
const reset = Date.now() + 3600_000;
fs.writeFileSync(file, JSON.stringify({
  activeAccount: "oc-a",
  quotas: {
    "a@example.com": { primaryUsedPercent: 88, primaryResetAt: reset },
    "b@example.com": { secondaryUsedPercent: 99, secondaryResetAt: reset },
    "c@example.com": { primaryUsedPercent: 1, primaryResetAt: reset },
  },
}));
const connections = ["a", "b", "c", "d", "e"].map(id => ({ type: "credential", method: "oauth", id }));
let active = "a", confirm = true;
const activations = [];
const hooks = {};
const events = new PassThrough({ objectMode: true });
const dispose = await plugin.setup({
  integration: {
    list: async () => ({ data: [{ id: "openai", connections }] }),
    connection: {
      active: async id => id === "openai" && connections.find(c => c.id === active),
      resolve: async ({ id }) => ({
        type: "oauth", methodID: "chatgpt-browser", access: "mock", metadata: { email: `${id}@example.com` },
      }),
    },
  },
  credential: { activate: async ({ credentialID }) => {
    activations.push(credentialID);
    if (confirm) active = credentialID;
  } },
  event: { subscribe({ types, signal }) {
    assert.ok(types.includes("session.step.failed"));
    signal.addEventListener("abort", () => events.end());
    return events;
  } },
  session: { hook: async (name, fn, scope) => {
    assert.equal(scope.providerID, "openai");
    hooks[name] = fn;
    return { dispose() { delete hooks[name]; } };
  } },
});
const model = { providerID: "openai", id: "gpt-6.3-astra" };
const limit = { type: "provider.chatgpt-limit", status: 200, message: "ChatGPT usage limit reached." };
const start = sessionID => hooks["model.request"]({ model, sessionID, kind: "primary" });
const retry = async (sessionID, error = limit, attempt = 2) => {
  const event = { model, sessionID, error, attempt, decision: { retry: false } };
  await hooks.retry(event);
  return event.decision;
};
const emit = async (name, sessionID, data = {}) => {
  events.write({ type: `session.step.${name}`, data: { sessionID, assistantMessageID: `msg-${sessionID}`, ...data } });
  await setImmediate();
};
const account = id => __test.statusReport().accounts.find(a => a.id === `oc-${id}`);
try {
  await Promise.all([start("one"), start("two")]);
  assert.equal((await retry("one", { type: "provider.server", status: 503 })).retry, false);
  assert.equal(activations.length, 0);
  // Early stream error: OpenCode calls retry before publishing step.started.
  const decisions = await Promise.all([retry("one"), retry("two")]);
  for (const decision of decisions) assert.deepEqual(decision, { retry: true, delay: 0 });
  assert.deepEqual(activations, ["c"]);
  assert.equal(active, "c");
  assert.equal(account("a").cooldownUntil, reset);
  assert.equal(account("a").quota.primaryUsedPercent, 100);
  assert.equal(account("c").active, true);
  assert.equal(JSON.parse(fs.readFileSync(file)).activeAccount, "oc-c");
  await emit("started", "one", { model, credentialID: "a" });
  await emit("failed", "one", { error: limit });
  assert.deepEqual(activations, ["c"]);

  // A failure after visible output switches the next turn without replay.
  await start("partial");
  await emit("started", "partial", { model, credentialID: "c" });
  await emit("first-token", "partial");
  assert.equal((await retry("partial")).retry, false);
  assert.equal(active, "d");
  await emit("failed", "partial", { error: limit });
  assert.deepEqual(activations, ["c", "d"]);

  // An unconfirmed activation must never produce a retry or persisted switch.
  confirm = false;
  await start("unconfirmed");
  assert.equal((await retry("unconfirmed")).retry, false);
  assert.equal(JSON.parse(fs.readFileSync(file)).activeAccount, "oc-d");
  assert.equal(account("e").active, false);
  confirm = true;
  // Some terminal errors only reach the event stream.
  await emit("started", "terminal", { model, credentialID: "d" });
  await emit("failed", "terminal", { error: { type: "provider.unknown", response: {
    body: JSON.stringify({ error: { code: "subscription_sharing_usage_limit_exceeded" } }),
  } } });
  assert.equal(active, "e");
  assert.equal(account("e").active, true);
  await start("last");
  assert.equal((await retry("last", limit, 3)).retry, false);
  assert.equal(account("e").cooling, true);
  assert.deepEqual(activations, ["c", "d", "e", "e"]);

  // Simulate a hot upgrade from the poller that overwrote a real cooldown.
  const a = globalThis.__codexProxyAccounts.get("oc-a");
  Object.assign(a.quota, { primaryUsedPercent: 0, primaryResetAt: reset + 3600_000, updatedAt: Date.now() });
  const b = globalThis.__codexProxyAccounts.get("oc-b");
  Object.assign(b, { cooldownUntil: reset, cooldownReason: "rate_limit_exceeded" });
  Object.assign(b.quota, { primaryUsedPercent: 0, secondaryUsedPercent: 0, updatedAt: Date.now() });
  const unload = await plugin.setup({});
  assert.equal(account("a").quota.primaryUsedPercent, 100);
  assert.equal(account("a").quota.primaryResetAt, reset);
  assert.equal(account("b").quota.primaryUsedPercent, 0, "a transient throttle is not a plan limit");
  await unload();
} finally {
  await dispose();
  globalThis.__codexProxyServer?.__codexShutdown();
}
assert.deepEqual(hooks, {});
