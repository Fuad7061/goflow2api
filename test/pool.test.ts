import test from "node:test";
import assert from "node:assert/strict";
import { AccountPool, analyzeCookieHealth } from "../src/accounts.js";
import { settingsStore } from "../src/settings.js";
import { config } from "../src/config.js";

test("account state machine tracks ready, verify_required, auth_required, cooling, disabled", () => {
  const pool = new AccountPool();
  const acc = {
    id: "acc-1",
    tags: ["generate", "edit"],
    priority: 2,
    cookies: [{ name: "OSID", value: "abc", domain: "flow.google.com" }],
  };
  pool.addOrUpdate(acc);
  assert.equal(pool.stateOf(acc), "ready");
  assert.equal(pool.eligibleCount("GEM_PIX_2"), 1);

  pool.markVerifyRequired("acc-1", true, "reCAPTCHA challenge");
  assert.equal(pool.stateOf(acc), "verify_required");
  assert.equal(pool.eligibleCount("GEM_PIX_2"), 0);

  pool.resetCircuitBreaker("acc-1");
  assert.equal(pool.stateOf(acc), "ready");
  assert.equal(pool.eligibleCount("GEM_PIX_2"), 1);

  pool.coolDown("acc-1", "GEM_PIX_2", 60_000);
  assert.equal(pool.stateOf(acc), "cooling");
  assert.equal(pool.eligibleCount("GEM_PIX_2"), 0);

  pool.markAuthFailed("acc-1", true);
  assert.equal(pool.stateOf(acc), "auth_required");

  pool.resetCircuitBreaker("acc-1");
  assert.equal(pool.stateOf(acc), "ready");

  acc.disabled = true;
  assert.equal(pool.stateOf(acc), "disabled");
});

test("analyzeCookieHealth detects essential Flow cookies", () => {
  const health = analyzeCookieHealth([
    { name: "OSID", value: "1", domain: "flow.google.com" },
    { name: "__Secure-OSID", value: "2", domain: "flow.google.com" },
    { name: "LSID", value: "3", domain: ".google.com" },
    { name: "__Secure-1PSIDTS", value: "4", domain: ".google.com" },
  ]);
  assert.equal(health.healthy, true);
  assert.equal(health.hasOsid, true);
  assert.equal(health.hasSecureOsid, true);
  assert.equal(health.hasLsid, true);
  assert.equal(health.hasPsidts, true);
  assert.equal(health.count, 4);

  const empty = analyzeCookieHealth([]);
  assert.equal(empty.healthy, false);
});

test("PoolRouter respects priority and tags across multiple accounts", () => {
  const pool = new AccountPool();
  pool.addOrUpdate({
    id: "low",
    priority: 0,
    tags: ["generate"],
    cookies: [{ name: "OSID", value: "1", domain: "flow.google.com" }],
  });
  pool.addOrUpdate({
    id: "vip",
    priority: 5,
    tags: ["generate", "edit"],
    cookies: [{ name: "OSID", value: "2", domain: "flow.google.com" }],
  });

  const pickedEdit = pool.acquire("GEM_PIX_2", "edit");
  assert.equal(pickedEdit?.account.id, "vip");
  pool.release("vip");

  const pickedPri = pool.acquire("GEM_PIX_2");
  assert.equal(pickedPri?.account.id, "vip");
  pool.release("vip");
});

test("settingsStore applies live overrides and resets cleanly", () => {
  const originalMax = config.maxConcurrency;
  const originalModel = config.defaultModel;
  settingsStore.applyPatch({ maxConcurrency: 12, defaultModel: "nano-banana-2.1", requestRateLimitPerMin: 30 }, false);
  assert.equal(config.maxConcurrency, 12);
  assert.equal(config.defaultModel, "nano-banana-2.1");
  assert.equal(config.requestRateLimitPerMin, 30);

  settingsStore.resetToDefaults();
  assert.equal(config.maxConcurrency, originalMax);
  assert.equal(config.defaultModel, originalModel);
});

test("routing strategies support fill_first and round_robin", () => {
  const pool = new AccountPool();
  pool.addOrUpdate({ id: "a", priority: 1, cookies: [{ name: "OSID", value: "1", domain: "flow.google.com" }] });
  pool.addOrUpdate({ id: "b", priority: 10, cookies: [{ name: "OSID", value: "2", domain: "flow.google.com" }] });

  config.routingStrategy = "fill_first";
  const f1 = pool.acquire("GEM_PIX_2");
  assert.equal(f1?.account.id, "b");
  pool.release("b");

  config.routingStrategy = "round_robin";
  const r1 = pool.acquire("GEM_PIX_2");
  pool.release(r1!.account.id);
  const r2 = pool.acquire("GEM_PIX_2");
  pool.release(r2!.account.id);
  assert.notEqual(r1?.account.id, r2?.account.id);

  config.routingStrategy = "least_loaded";
});
