// Invoked in an isolated child by run-tests.mjs. Exercise the public plugin
// setup/cleanup with OpenCode's hook and event interfaces and fake identities.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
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
const models = ["openai", "codex"].flatMap(providerID => ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-5.6-luna"].map(id => ({
  providerID, id,
  variants: ["low", "medium", "high"].map(id => ({ id, settings: { reasoningEffort: id, reasoningSummary: "auto" } })),
})));
const unsupported = [
  { ...models[0], providerID: "other" },
  { ...models[0], id: "low-only", variants: models[0].variants.slice(0, 1) },
  { ...models[0], id: "no-low", variants: models[0].variants.slice(1) },
];
let rpc;
fs.writeFileSync(path.join(path.dirname(file), ".codex-models.json"), JSON.stringify({ models: [
  { slug: "gpt-6.3-astra", service_tiers: [{ id: "priority", name: "Fast" }] },
  { slug: "gpt-6.2-sol", additional_speed_tiers: ["fast"] },
  { slug: "other", priority: 1 },
] }));
const events = new PassThrough({ objectMode: true });
const dispose = await plugin.setup({
  rpc: { register(schema, methods) {
    assert.ok(schema.methods.setFastMode);
    rpc = methods;
  } },
  integration: {
    list: async () => ({ data: [{ id: "openai", connections }] }),
    connection: {
      active: async id => id === "openai" && connections.find(c => c.id === active),
      resolve: async ({ id }) => ({
        type: "oauth", methodID: "chatgpt-browser", access: "mock", metadata: { email: `${id}@example.com`, plan_type: id === "b" ? "plus" : "team" },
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
  model: { transform(fn) {
    const editor = {
      list: () => [...models, ...unsupported],
      update: (provider, id, edit) => edit(models.find(m => m.providerID === provider && m.id === id)),
    };
    fn(editor);
    fn(editor);
    return { dispose() {} };
  } },
  session: { hook: async (name, fn, scope) => {
    if (!scope && name === "context") {
      hooks.balanced = fn;
      return { dispose() { delete hooks.balanced; } };
    }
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
  for (const { providerID, id, variants } of models) {
    assert.deepEqual(variants.map(v => v.id), ["low", "balanced", "medium", "high"]);
    assert.deepEqual(variants[1].settings, variants[2].settings);
    const event = { model: { id, providerID, variant: "balanced" }, system: [{ type: "text", text: "Original" }] };
    await hooks.balanced(event);
    await hooks.balanced(event);
    assert.equal(event.system.length, 2);
    assert.equal(event.system[0].text, "Original");
    assert.match(event.system[1].text, /Keep reasoning brief/);
    for (const override of [{ variant: "medium" }, { providerID: "other" }]) {
      const system = [];
      await hooks.balanced({ model: { ...event.model, ...override }, system });
      assert.deepEqual(system, []);
    }
  }
  const tier = async (ref = model, options = {}) => {
    await hooks.context({ model: ref, options });
    return options.serviceTier;
  };
  assert.equal(await tier(), undefined);
  await setImmediate();
  const clock = Date.now;
  const cutoff = new Date(2027, 0, 1).getTime();
  Date.now = () => cutoff - 1;
  assert.deepEqual(__test.statusReport().fastModels, [model.id, "gpt-6.2-sol"]);
  assert.equal((await rpc.setFastMode({ enabled: "false" })).ok, false);
  assert.deepEqual(await rpc.setFastMode({ enabled: true }), { ok: true, fastMode: true });
  assert.equal(JSON.parse(fs.readFileSync(file)).fastMode, true);
  assert.equal(JSON.parse(fs.readFileSync(file)).fastModeUntil, cutoff);
  assert.equal(await tier(), "priority");
  active = "b";
  assert.equal(await tier(), undefined, "promotion skips Plus");
  active = "a";
  assert.equal(await tier({ ...model, id: "gpt-6.2-sol" }), "priority");
  assert.equal(await tier(model, { serviceTier: "default" }), "default");
  assert.equal(await tier({ ...model, id: "other" }), undefined);
  assert.equal(await tier({ ...model, providerID: "other" }), undefined);
  connections[0].method = "api";
  assert.equal(await tier(), undefined);
  connections[0].method = "oauth";
  Date.now = () => cutoff;
  assert.equal(await tier(), undefined, "midnight ends Fast without waiting for a refresh");
  assert.equal(__test.statusReport().fastMode, false);
  assert.equal((await rpc.setFastMode({ enabled: true })).ok, false, "stale promo click rejected");
  assert.equal((await rpc.setFastMode({ enabled: true, allowExtraUsage: true })).ok, true);
  assert.equal(await tier(), "priority");
  assert.deepEqual(await rpc.setFastMode({ enabled: false }), { ok: true, fastMode: false });
  Date.now = clock;
  assert.equal(await tier(), undefined);
  assert.equal(JSON.parse(fs.readFileSync(file)).fastMode, false);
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
