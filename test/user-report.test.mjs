import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizeReport, aggregateUserStats } from "../src/user-report.js";

const NOW = Date.now();

test("sanitizeReport accepts a valid report and normalizes numbers/booleans", () => {
  const r = sanitizeReport({
    mirrorId: "hi-gg-z321-cc-cd",
    at: NOW,
    ok: 1,
    reachable: 1,
    throttled: 0,
    latencyMs: 123.7,
    speedBps: 456.2,
    status: 200,
    connFailed: 0,
    ctSuspect: 1,
    error: "x",
  }, NOW);
  assert.equal(r.mirrorId, "hi-gg-z321-cc-cd");
  assert.equal(r.ok, true);
  assert.equal(r.reachable, true);
  assert.equal(r.throttled, false);
  assert.equal(r.connFailed, false);
  assert.equal(r.ctSuspect, true);
  assert.equal(r.latencyMs, 124);
  assert.equal(r.speedBps, 456);
  assert.equal(r.status, 200);
});

test("sanitizeReport rejects bad ids, out-of-window timestamps and oversizes error", () => {
  assert.equal(sanitizeReport({ mirrorId: "", at: NOW }, NOW), null);
  assert.equal(sanitizeReport({ mirrorId: "bad id!", at: NOW }, NOW), null);
  assert.equal(sanitizeReport({ mirrorId: "ok-id", at: NOW - 8 * 24 * 3600 * 1000 }, NOW), null);
  assert.equal(sanitizeReport({ mirrorId: "ok-id", at: NOW + 2 * 3600 * 1000 }, NOW), null);
  assert.equal(sanitizeReport({ mirrorId: "ok-id", at: "not-a-number" }, NOW), null);
  const r = sanitizeReport({ mirrorId: "ok-id", at: NOW, error: "e".repeat(500) }, NOW);
  assert.equal(r.error.length, 300);
});

test("sanitizeReport drops physical outliers that a spammer would forge", () => {
  // Sub-1ms latency, >5-minute latency and >5Gbps speed are not real browser
  // measurements and must not pollute the crowd baseline.
  const r0 = sanitizeReport({ mirrorId: "ok-id", at: NOW, latencyMs: 0, speedBps: 1e12 }, NOW);
  assert.equal(r0.latencyMs, null);
  assert.equal(r0.speedBps, 0);
  const r1 = sanitizeReport({ mirrorId: "ok-id", at: NOW, latencyMs: 600000, speedBps: 3e10 }, NOW);
  assert.equal(r1.latencyMs, null);
  assert.equal(r1.speedBps, 0);
  // A real fast LAN measurement still passes.
  const r2 = sanitizeReport({ mirrorId: "ok-id", at: NOW, latencyMs: 42, speedBps: 1.5e8 }, NOW);
  assert.equal(r2.latencyMs, 42);
  assert.equal(r2.speedBps, 150000000);
});

test("uploadRateOk caps an IP per hour and allows a real batch", async () => {
  const { uploadRateOk } = await import("../src/user-report.js");
  // A genuine one-click run (~39 reports over a few seconds) must pass.
  for (let i = 0; i < 39; i++) assert.equal(uploadRateOk("203.0.113.9"), true, "batch " + i);
  // The next reports within the same hour are capped at 45/hour.
  assert.equal(uploadRateOk("203.0.113.9"), true); // 40
  assert.equal(uploadRateOk("203.0.113.9"), true); // 41
  assert.equal(uploadRateOk("203.0.113.9"), true); // 42
  assert.equal(uploadRateOk("203.0.113.9"), true); // 43
  assert.equal(uploadRateOk("203.0.113.9"), true); // 44
  assert.equal(uploadRateOk("203.0.113.9"), true); // 45
  assert.equal(uploadRateOk("203.0.113.9"), false, "46th report must be refused");
  // A different IP is not blocked.
  assert.equal(uploadRateOk("198.51.100.4"), true);
});

test("aggregateUserStats computes samples, p50/p95, median speed and ctSuspect", () => {
  const rows = [];
  for (let i = 1; i <= 10; i++) {
    rows.push({
      id: "m1",
      ok: 1,
      reachable: 1,
      throttled: 0,
      ctSuspect: i <= 2 ? 1 : 0,
      latencyMs: i * 10,
      speedBps: i * 1000,
    });
  }
  rows.push({ id: "m2", ok: 0, reachable: 0, throttled: 0, ctSuspect: 1, latencyMs: 0, speedBps: 0 });
  const stats = aggregateUserStats(rows, NOW);
  const m1 = stats.find((s) => s.mirrorId === "m1");
  const m2 = stats.find((s) => s.mirrorId === "m2");
  assert.ok(m1 && m2);
  assert.equal(m1.samples, 10);
  assert.equal(m1.ctSuspect, 2);
  assert.equal(m1.okRate, 1);
  assert.equal(m1.p50LatencyMs, 60); // sorted 10..100, idx round(0.5*9)=5 -> 60
  assert.equal(m1.p95LatencyMs, 100);
  assert.equal(m1.medianSpeedBps, 6000);
  assert.equal(m2.samples, 1);
  assert.equal(m2.okRate, 0);
  assert.equal(m2.ctSuspect, 1);
  assert.ok(stats[0].samples >= stats[stats.length - 1].samples, "sorted by samples desc");
});

test("aggregateUserStats buckets per region and keeps unknown region", () => {
  const rows = [
    { id: "m1", ok: 1, reachable: 1, throttled: 0, ctSuspect: 0, latencyMs: 40, speedBps: 0, region: "CN" },
    { id: "m1", ok: 1, reachable: 1, throttled: 0, ctSuspect: 0, latencyMs: 60, speedBps: 0, region: "CN" },
    { id: "m1", ok: 0, reachable: 0, throttled: 0, ctSuspect: 1, latencyMs: 0, speedBps: 0, region: "US" },
    { id: "m2", ok: 1, reachable: 1, throttled: 0, ctSuspect: 0, latencyMs: 30, speedBps: 0 },
  ];
  const stats = aggregateUserStats(rows, NOW);
  const m1 = stats.find((s) => s.mirrorId === "m1");
  const m2 = stats.find((s) => s.mirrorId === "m2");
  assert.equal(m1.samples, 3);
  assert.equal(m1.regions.CN.samples, 2);
  assert.equal(m1.regions.CN.okRate, 1);
  assert.equal(m1.regions.CN.p50LatencyMs, 60);
  assert.equal(m1.regions.US.samples, 1);
  assert.equal(m1.regions.US.okRate, 0);
  assert.equal(m2.regions["?"].samples, 1, "missing region falls into unknown bucket");
});
