import { test } from "node:test";
import assert from "node:assert/strict";

import { adminAuthed, adminHtml } from "../src/admin.js";
import { diffStatuses, statusOfResult, buildAlertText, alertWebhookBody, runAlertCheck } from "../src/alerts.js";
import { RateLimiter, doRateOk } from "../src/rate-limiter.js";

test("adminAuthed: accepts x-admin-token or Bearer matching EXPORT_TOKEN/ADMIN_TOKEN", async () => {
  const env = { EXPORT_TOKEN: "secret-123" };
  assert.equal(adminAuthed(new Request("https://ms.example/__api/admin/overview", { headers: { "x-admin-token": "secret-123" } }), env), true);
  assert.equal(adminAuthed(new Request("https://ms.example/__api/admin/overview", { headers: { authorization: "Bearer secret-123" } }), env), true);
  assert.equal(adminAuthed(new Request("https://ms.example/__api/admin/overview", { headers: { "x-admin-token": "wrong" } }), env), false);
  assert.equal(adminAuthed(new Request("https://ms.example/__api/admin/overview"), env), false);
  assert.equal(adminAuthed(new Request("https://ms.example/__api/admin/overview", { headers: { "x-admin-token": "x" } }), {}), false);
  assert.equal(adminAuthed(new Request("https://ms.example/__api/admin/overview", { headers: { "x-admin-token": "adm" } }), { ADMIN_TOKEN: "adm", EXPORT_TOKEN: "x" }), true);
  assert.ok(adminHtml().includes("/__api/admin/overview"));
  assert.ok(adminHtml().includes("/__probe"));
  assert.ok(adminHtml().includes("/api/catalog"));
});

test("diffStatuses / statusOfResult: detect failures, throttles and recoveries", () => {
  assert.equal(statusOfResult({ reachable: false }), "failed");
  assert.equal(statusOfResult({ reachable: true, throttled: true }), "throttled");
  assert.equal(statusOfResult({ reachable: true, ok: true }), "ok");
  assert.equal(statusOfResult({ reachable: true, ok: false }), "degraded");

  const d = diffStatuses(
    { a: "ok", b: "failed", c: "throttled", d: "failed", e: "ok" },
    { a: "failed", b: "ok", c: "throttled", d: "failed", e: "throttled" },
  );
  assert.deepEqual(d.newlyFailed, ["a"]);
  assert.deepEqual(d.newlyThrottled, ["e"]);
  assert.deepEqual(d.newlyRecovered, ["b"]);

  const text = buildAlertText(d);
  assert.ok(text.includes("新失败: a"));
  assert.ok(text.includes("新限流: e"));
  assert.ok(text.includes("已恢复: b"));
  assert.equal(JSON.parse(alertWebhookBody("generic", "hi")).text.includes("hi"), true);
  assert.equal(JSON.parse(alertWebhookBody("dingtalk", "hi")).msgtype, "text");
  assert.equal(JSON.parse(alertWebhookBody("feishu", "hi")).text.content.includes("hi"), true);
});

test("runAlertCheck: sends only on transitions and persists state in KV", async () => {
  const map = new Map();
  const store = {
    async get(k, type) { return map.has(k) ? (type === "json" ? JSON.parse(map.get(k)) : map.get(k)) : null; },
    async put(k, v) { map.set(k, v); },
  };
  const env = { ALERT_WEBHOOK: "https://hooks.example/x", ALERT_WEBHOOK_FORMAT: "generic", CATALOG: store };
  const sent = [];
  const fakeFetch = async (url, init) => { sent.push({ url, body: init.body }); return new Response("ok", { status: 200 }); };

  // No webhook configured -> no-op.
  const none = await runAlertCheck({ CATALOG: store }, { a: "failed" });
  assert.equal(none.sent, false);
  assert.equal(none.reason, "no-webhook");

  // First run: state is empty -> "a" is reported failed.
  const r1 = await runAlertCheck(env, { a: "failed", b: "ok" }, fakeFetch);
  assert.equal(r1.sent, true);
  assert.equal(sent.length, 1);
  assert.ok(JSON.parse(sent[0].body).text.includes("新失败: a"));

  // Same map again: no transition -> no webhook.
  const r2 = await runAlertCheck(env, { a: "failed", b: "ok" }, fakeFetch);
  assert.equal(r2.sent, false);
  assert.equal(r2.changed, 0);
  assert.equal(sent.length, 1);

  // Recovery notification.
  const r3 = await runAlertCheck(env, { a: "ok", b: "ok" }, fakeFetch);
  assert.equal(r3.sent, true);
  assert.ok(JSON.parse(sent[1].body).text.includes("已恢复: a"));
});

function fakeState() {
  const m = new Map();
  return {
    storage: {
      async get(k) { return m.get(k); },
      async put(k, v) { m.set(k, v); },
    },
  };
}

test("RateLimiter DO: enforces the limit and resets after the window", async () => {
  const state = fakeState();
  const rl = new RateLimiter(state, {});
  const call = (key, limit, windowMs) =>
    rl.fetch(new Request("https://rate-limiter/check", { method: "POST", body: JSON.stringify({ key, limit, windowMs }) }));

  assert.equal((await call("ip1", 2, 60000)).status, 200);
  assert.equal((await call("ip1", 2, 60000)).status, 200);
  const third = await call("ip1", 2, 60000);
  assert.equal(third.status, 429);
  assert.equal((await third.json()).ok, false);
  // Other keys are independent.
  assert.equal((await call("ip2", 2, 60000)).status, 200);
  // Bad payload -> 400.
  assert.equal((await rl.fetch(new Request("https://rate-limiter/check", { method: "POST", body: "x" }))).status, 400);
  assert.equal((await rl.fetch(new Request("https://rate-limiter/check", { method: "POST", body: JSON.stringify({}) }))).status, 400);

  // Window expiry resets the counter (rewrite the stored timestamp into the past).
  const rec = await state.storage.get("rl:ip1");
  rec.t = Date.now() - 120000;
  await state.storage.put("rl:ip1", rec);
  assert.equal((await call("ip1", 2, 60000)).status, 200);
});

test("doRateOk: uses the DO binding and returns null when absent", async () => {
  assert.equal(await doRateOk({}, "ingest", "1.2.3.4", 10, 1000), null);
  let calls = 0;
  const env = {
    RATE_LIMITER: {
      idFromName: () => "id",
      get: () => ({
        async fetch(_u, init) {
          calls++;
          const b = JSON.parse(init.body);
          return new Response(JSON.stringify({ ok: b.key === "good" }), { status: b.key === "good" ? 200 : 429 });
        },
      }),
    },
  };
  assert.equal(await doRateOk(env, "ingest", "good", 10, 1000), true);
  assert.equal(await doRateOk(env, "ingest", "bad", 10, 1000), false);
  assert.equal(calls, 2);
  // A throwing binding falls back (null) rather than failing the request.
  const broken = { RATE_LIMITER: { idFromName: () => "id", get: () => ({ async fetch() { throw new Error("boom"); } }) } };
  assert.equal(await doRateOk(broken, "ingest", "good", 10, 1000), null);
});
