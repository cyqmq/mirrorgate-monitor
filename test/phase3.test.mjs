import { test } from "node:test";
import assert from "node:assert/strict";

import { computeTrend, sanitizeIngestReport, ingestRateOk, aggregateIngestStats } from "../src/phase3.js";
import { handleCatalogRequest, catalogKey } from "../src/catalog-endpoint.js";

function series(vals) {
  return vals.map((v, i) => ({ hour: i * 3600000, samples: 10, okSamples: v.ok, p50LatencyMs: v.lat, avgSpeedBps: v.spd }));
}

test("computeTrend: improving / degrading / stable directions and EWMA values", () => {
  const improving = computeTrend(series([
    { ok: 5, lat: 400, spd: 1000000 },
    { ok: 7, lat: 350, spd: 1500000 },
    { ok: 9, lat: 300, spd: 2000000 },
    { ok: 10, lat: 280, spd: 2200000 },
  ]));
  assert.equal(improving.direction, "improving");
  assert.ok(improving.reliability > 0.8);
  assert.ok(improving.reliabilitySlope > 0);
  assert.ok(improving.ewmaLatencyMs > 0 && improving.ewmaSpeedBps > 0);
  assert.equal(improving.samples, 4);

  const degrading = computeTrend(series([
    { ok: 10, lat: 200, spd: 2000000 },
    { ok: 8, lat: 300, spd: 1500000 },
    { ok: 5, lat: 500, spd: 800000 },
    { ok: 2, lat: 900, spd: 300000 },
  ]));
  assert.equal(degrading.direction, "degrading");
  assert.ok(degrading.reliabilitySlope < 0);

  const stable = computeTrend(series(Array.from({ length: 6 }, () => ({ ok: 10, lat: 300, spd: 1500000 }))));
  assert.equal(stable.direction, "stable");

  assert.equal(computeTrend([]), null);
  assert.equal(computeTrend(null), null);
});

test("sanitizeIngestReport: validates mirrorId/time, clamps fields, server-only region", () => {
  const now = 1700000000000;
  const ok = sanitizeIngestReport({
    mirrorId: "gh-proxy-org", at: now - 1000, ok: true, latencyMs: 123.4, bytes: 5000,
    source: "gateway", error: "x".repeat(500), region: "evil-client-region",
  }, now, { region: "US" });
  assert.deepEqual(ok, {
    mirrorId: "gh-proxy-org", at: now - 1000, ok: true, latencyMs: 123, bytes: 5000,
    region: "US", source: "gateway", error: "x".repeat(200),
  });

  const bad = [
    null,
    { mirrorId: "BAD ID", at: now, ok: true },
    { mirrorId: "m1", at: now - 48 * 3600 * 1000, ok: true }, // too old
    { mirrorId: "m1", at: now + 2 * 3600 * 1000, ok: true }, // too future
    { mirrorId: "", at: now, ok: true },
  ];
  for (const r of bad) assert.equal(sanitizeIngestReport(r, now, { region: "US" }), null);

  // Oversized latency/bytes are dropped to null/0 rather than trusted.
  const clamped = sanitizeIngestReport({ mirrorId: "m1", at: now, ok: false, latencyMs: 999999999, bytes: -5 }, now, {});
  assert.equal(clamped.latencyMs, null);
  assert.equal(clamped.bytes, 0);
  assert.equal(clamped.ok, false);
});

test("ingestRateOk: per-IP per-minute cap rejects bursts", () => {
  assert.equal(ingestRateOk(""), false);
  const ip = "203.0.113.7-" + Math.random();
  let allowed = 0;
  for (let i = 0; i < 40; i++) if (ingestRateOk(ip)) allowed++;
  assert.equal(allowed, 30, "burst cap should allow exactly 30 per minute");
  assert.equal(ingestRateOk(ip), false);
});

test("aggregateIngestStats: groups by mirror with okRate / p50 latency / avg bytes", () => {
  const rows = [
    { id: "m1", ok: 1, latencyMs: 100, bytes: 1000 },
    { id: "m1", ok: 1, latencyMs: 200, bytes: 2000 },
    { id: "m1", ok: 0, latencyMs: 300, bytes: 0 },
    { id: "m2", ok: 1, latencyMs: 50, bytes: 500 },
  ];
  const stats = aggregateIngestStats(rows);
  const m1 = stats.find((s) => s.mirrorId === "m1");
  assert.equal(m1.samples, 3);
  assert.equal(m1.okRate, 0.67);
  assert.equal(m1.p50LatencyMs, 200);
  assert.equal(m1.avgBytes, 1000);
  assert.equal(stats[0].mirrorId, "m1");
});

function mockKV() {
  const m = new Map();
  return {
    map: m,
    async getWithMetadata(key) {
      const e = m.get(key);
      return e ? { value: e.value, metadata: e.metadata } : { value: null, metadata: null };
    },
    async put(key, value, opts) {
      m.set(key, { value, metadata: opts && opts.metadata });
    },
  };
}

test("catalog endpoint: PUT guarded by EXPORT_TOKEN, GET with ETag / If-None-Match 304", async () => {
  const env = { CATALOG: mockKV(), EXPORT_TOKEN: "top-secret", CATALOG_CHANNEL: "stable" };
  const catalog = {
    meta: { version: 3, updatedAt: "2026-12-27T00:00:00Z", digest: "sha256:abc", channel: "stable", expiresAt: "2027-01-01T00:00:00Z" },
    mirrors: [{ id: "m1" }],
    signature: { alg: "ed25519", keyId: "k", sig: "AAAA" },
  };
  const body = JSON.stringify(catalog);
  const url = new URL("https://ms.example/api/catalog");

  // No store configured -> 503.
  const noStore = await handleCatalogRequest(new Request(url, { method: "GET" }), {}, url);
  assert.equal(noStore.status, 503);

  // PUT without token -> 403.
  const unauth = await handleCatalogRequest(new Request(url, { method: "PUT", body }), env, url);
  assert.equal(unauth.status, 403);

  // PUT with token -> 200 + ETag.
  const put = await handleCatalogRequest(new Request(url, { method: "PUT", body, headers: { Authorization: "Bearer top-secret" } }), env, url);
  assert.equal(put.status, 200);
  const putJson = await put.json();
  assert.equal(putJson.ok, true);
  assert.match(putJson.etag, /^"[0-9a-f]{64}"$/);
  assert.equal(env.CATALOG.map.has(catalogKey("stable")), true);

  // GET -> 200 + same body + ETag header.
  const get = await handleCatalogRequest(new Request(url, { method: "GET" }), env, url);
  assert.equal(get.status, 200);
  assert.equal(get.headers.get("etag"), putJson.etag);
  assert.equal(get.headers.get("x-catalog-version"), "3");
  assert.equal(await get.text(), body);

  // GET with If-None-Match -> 304, no body.
  const notMod = await handleCatalogRequest(new Request(url, { method: "GET", headers: { "If-None-Match": putJson.etag } }), env, url);
  assert.equal(notMod.status, 304);
  assert.equal(await notMod.text(), "");

  // Missing channel -> 404; invalid channel -> 400.
  const missingUrl = new URL("https://ms.example/api/catalog?channel=beta");
  const missing = await handleCatalogRequest(new Request(missingUrl, { method: "GET" }), env, missingUrl);
  assert.equal(missing.status, 404);
  const invalidUrl = new URL("https://ms.example/api/catalog?channel=BAD%20!");
  const invalid = await handleCatalogRequest(new Request(invalidUrl, { method: "GET" }), env, invalidUrl);
  assert.equal(invalid.status, 400);

  // PUT with unsigned JSON -> 400.
  const unsigned = await handleCatalogRequest(new Request(url, { method: "PUT", body: JSON.stringify({ mirrors: [] }), headers: { Authorization: "Bearer top-secret" } }), env, url);
  assert.equal(unsigned.status, 400);
});
