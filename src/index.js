/*
 * MirrorGate Monitor station Worker.
 *
 * Routes:
 *   GET /                  -> static dashboard (public/)
 *   GET /api/summary       -> latest probe per mirror + status counts
 *   GET /api/history       -> hourly aggregates (?mirror=&hours=)
 *   GET /api/baseline      -> latest results shaped like a mirror baseline
 *   GET /api/export        -> un-exported hourly rows (?afterHour=)
 *   GET /api/health        -> worker / db health
 *   scheduled (cron)       -> probe mirrors, write D1, aggregate, prune
 */
import mirrorData from "./mirrors.json";
import { probeKinds, aggregateKindResults, ARCHIVE_PROBE_URL, WEB_PROBE_URL, SOFT_KINDS } from "./probe.js";

const MIRRORS = (mirrorData.mirrors || []).filter((m) => !m.offlineSince);
const PROBE_URLS = mirrorData.probeUrls || {};
const PROBE_CANDIDATES = [
  { url: PROBE_URLS.latency },
  { url: PROBE_URLS.speed },
];
// Raw files and release/archive downloads are measured separately: mirrors
// often serve one while throttling/breaking the other (chenc, free.cn.eu.org).
const PROBE_KINDS = [
  { kind: "raw", candidates: PROBE_CANDIDATES },
  { kind: "archive", candidates: [{ url: PROBE_URLS.archive || ARCHIVE_PROBE_URL }] },
  { kind: "web", candidates: [{ url: PROBE_URLS.web || WEB_PROBE_URL }], soft: true },
];

// Parse the per-kind results persisted as JSON on a probe row. Legacy rows
// (before kind-splitting) have none and fall back to the single raw verdict.
function parseKindResults(p) {
  if (!p) return null;
  if (p.kindResults && typeof p.kindResults === "object") return p.kindResults;
  const raw = p.kindsJson;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const o = JSON.parse(raw);
      if (o && typeof o === "object") return o;
    } catch (e) { /* corrupt: fall back */ }
  }
  return null;
}

// Normalized view of a probe row: ok only when every probed kind is usable,
// partial (degraded) when one kind works and another does not.
function probeView(p) {
  if (!p) {
    return { status: "unknown", partial: false, kindResults: null, error: "", errorKind: "", latencyMs: 0, speedBps: 0 };
  }
  const kr = parseKindResults(p);
  const rows = kr ? Object.keys(kr).map((k) => kr[k]).filter(Boolean) : [];
  if (!rows.length) {
    const status = p.throttled ? "throttled" : (!p.reachable || !p.ok) ? "failed" : "ok";
    return {
      status,
      partial: false,
      kindResults: null,
      cors: p.cors || "unknown",
      error: p.error || "",
      errorKind: p.errorKind || "",
      latencyMs: p.latencyMs || 0,
      speedBps: p.speedBps || 0,
    };
  }
  // Soft kinds (web pages) never drag the mirror's overall download status.
  const effective = rows.filter((r) => !SOFT_KINDS.has(r.kind));
  const pool = effective.length ? effective : rows;
  const okRows = pool.filter((r) => r.ok);
  const allOk = okRows.length === pool.length;
  const partial = okRows.length > 0 && !allOk;
  const allThrottled = pool.every((r) => r.throttled);
  const status = allOk ? "ok" : partial ? "degraded" : (allThrottled ? "throttled" : "failed");
  // For a partial result the usable kind's latency/speed is the meaningful
  // metric (the failing raw kind may have no latency at all).
  const metricRow = partial ? okRows[0] : null;
  let cors = p.cors || "unknown";
  for (const r of rows) {
    const c = r.cors || "unknown";
    if (c === "yes") { cors = "yes"; break; }
    if (c === "origin" && cors !== "yes") cors = "origin";
    else if (c === "no" && cors === "unknown") cors = "no";
  }
  return {
    status,
    partial,
    kindResults: kr,
    cors,
    error: p.error || "",
    errorKind: p.errorKind || "",
    latencyMs: metricRow ? (metricRow.latencyMs || 0) : (p.latencyMs || 0),
    speedBps: metricRow ? (metricRow.speedBps || 0) : (p.speedBps || 0),
  };
}
import {
  initSchema,
  insertProbe,
  insertUserProbes,
  userProbeStats,
  latestPerMirror,
  hourlySummary,
  getWatermark,
  setWatermark,
  pruneRaw,
  userRegionStats,
  insertDownloadReports,
  downloadStats,
} from "./db.js";
import { uploadRateOk, sanitizeReport, aggregateUserStats } from "./user-report.js";
import { ingestRateOk, sanitizeIngestReport, aggregateIngestStats, computeTrend } from "./phase3.js";
import { handleCatalogRequest } from "./catalog-endpoint.js";
import { adminAuthed, adminOverview, adminHtml } from "./admin.js";
import { doRateOk } from "./rate-limiter.js";
import { runAlertCheck, statusOfResult } from "./alerts.js";

export { RateLimiter } from "./rate-limiter.js";

const CONCURRENCY = 4;
const RAW_RETENTION_MS = 7 * 24 * 3600 * 1000; // keep 7 days of raw samples
const HOUR_MS = 3600 * 1000;

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=300, s-maxage=300, stale-while-revalidate=600",
      ...extra,
    },
  });
}

// Short-lived in-isolate cache for expensive read-only aggregates (trend /
// regions / crowd stats) so repeated console/router polls do not re-scan D1
// rows on every request (rows_read budget).
const auxCache = new Map();
const AUX_TTL_MS = 90 * 1000;
async function cachedAux(key, fn) {
  const now = Date.now();
  const hit = auxCache.get(key);
  if (hit && now - hit.at < AUX_TTL_MS) return hit.value;
  const value = await fn();
  auxCache.set(key, { at: now, value });
  if (auxCache.size > 64) auxCache.clear();
  return value;
}

// Optional read offload to the PHP/MySQL host (env.OFFLOAD_API): try the PHP
// snapshot API first; any error/timeout returns null so the caller falls back
// to D1. Keeps the monitor Worker's D1 rows_read and invocation cost down.
async function offloadFetch(env, pathWithQuery) {
  const base = env && typeof env.OFFLOAD_API === "string" ? env.OFFLOAD_API.trim().replace(/\/+$/, "") : "";
  if (!base) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 2500);
  try {
    const res = await fetch(base + pathWithQuery, { headers: { accept: "application/json" }, signal: ctl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const body = await res.json();
    return body && body.ok === true ? body : null;
  } catch (e) {
    clearTimeout(timer);
    return null;
  }
}

function corsHeaders(req) {
  const origin = req.headers.get("Origin") || "";
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}


async function pool(items, worker) {
  const out = new Array(items.length);
  let i = 0;
  async function run() {
    for (;;) {
      const idx = i++;
      if (idx >= items.length) return;
      out[idx] = await worker(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, run));
  return out;
}

function truncateHour(ms) {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function aggregateHour(db, hour, mirrorIds) {
  for (const id of mirrorIds) {
    const rows = await db
      .prepare(
        `SELECT ok, reachable, throttled, latency_ms, speed_bps
         FROM probes WHERE mirror_id = ?1 AND at >= ?2 AND at < ?3`,
      )
      .bind(id, hour, hour + HOUR_MS)
      .all();
    const rs = rows.results || [];
    if (!rs.length) continue;
    const lats = rs.filter((r) => r.reachable && r.ok && r.latency_ms > 0).map((r) => r.latency_ms).sort((a, b) => a - b);
    const speeds = rs.filter((r) => r.speed_bps > 0).map((r) => r.speed_bps);
    const avgSpeed = speeds.length
      ? Math.round(speeds.reduce((a, b) => a + b, 0) / speeds.length)
      : null;
    await db
      .prepare(
        `INSERT INTO probe_hourly
           (mirror_id, hour, samples, ok_samples, reachable_samples, throttle_samples,
            p50_latency_ms, p95_latency_ms, avg_speed_bps)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(mirror_id, hour) DO UPDATE SET
           samples = ?3, ok_samples = ?4, reachable_samples = ?5, throttle_samples = ?6,
           p50_latency_ms = ?7, p95_latency_ms = ?8, avg_speed_bps = ?9`,
      )
      .bind(
        id,
        hour,
        rs.length,
        rs.filter((r) => r.ok).length,
        rs.filter((r) => r.reachable).length,
        rs.filter((r) => r.throttled).length,
        percentile(lats, 50),
        percentile(lats, 95),
        avgSpeed,
      )
      .run();
  }
}

// A free-plan Worker invocation may only make ~50 subrequests. Probing raw +
// archive + DoH diagnosis for all 35 mirrors every 5 minutes would blow that
// budget (the tail mirrors then fail with "无法连接镜像"). Runs are budgeted:
//   - raw: all mirrors (latency; + speed sample on the hourly pass for a slice)
//   - archive: a rotating slice each pass, carrying the previous archive result
//     forward for the rest (every mirror refreshes within ~30 minutes)
//   - DoH DNS/blocked diagnosis: previous failures first, then a rotating slice
// Worst case: 35 raw + 10 archive/speed + 4 DoH = 49 subrequests.
const ARCHIVE_SLICE = 8;
const SPEED_SLICE = 10;
const WEB_SLICE = 4;
const DIAGNOSE_SLICE = 4;
const FIVE_MIN_MS = 5 * 60 * 1000;

function rotatingIds(items, count, bucket) {
  const out = new Set();
  if (!items.length || count <= 0) return out;
  const n = Math.min(count, items.length);
  // Advance by the slice width, not by one: adjacent passes must NOT overlap
  // by n-1 mirrors (which left the tail of the catalog stale for many passes).
  const start = (((bucket * n) % items.length) + items.length) % items.length;
  for (let i = 0; i < n; i++) out.add(items[(start + i) % items.length].id);
  return out;
}

// DoH diagnosis is budgeted (only a few failures per pass), so a failed kind
// that is not re-diagnosed this pass must retain a previously proven
// DNS/blocked verdict instead of flickering back to the generic connect error.
function preserveDiagnosis(cur, prev) {
  if (!cur || !prev || cur.ok) return cur;
  const ek = prev.errorKind;
  if ((ek === "dns" || ek === "blocked") && (!cur.errorKind || cur.errorKind === "connect")) {
    return { ...cur, errorKind: ek, error: prev.error || cur.error };
  }
  return cur;
}

async function runProbePass(env, withSpeed) {
  await initSchema(env.DB);
  const now = Date.now();
  const hour = truncateHour(now);
  const bucket = Math.floor(now / FIVE_MIN_MS);
  const ids = MIRRORS.map((m) => m.id);

  // Previous rows: carry forward kinds not probed this pass, and prioritize
  // DNS/blocked diagnosis for mirrors that failed last time. Use a 60-minute
  // lookback, NOT the whole table: every mirror gets a fresh raw probe every 5
  // minutes and archive/web rotate within 25/45 minutes, so the latest row per
  // mirror is always inside this window. Reading all rows (72h retention) on
  // every 5-minute pass is what blows the D1 free-plan rows_read quota.
  const prevRows = await latestPerMirror(env.DB, now - 60 * 60 * 1000);
  const prevById = Object.fromEntries(prevRows.map((r) => [r.id, r]));

  const archiveIds = withSpeed ? new Set() : rotatingIds(MIRRORS, ARCHIVE_SLICE, bucket);
  const speedIds = withSpeed ? rotatingIds(MIRRORS, SPEED_SLICE, bucket) : new Set();
  const webIds = withSpeed ? new Set() : rotatingIds(MIRRORS, WEB_SLICE, bucket);
  const diagnoseIds = new Set(rotatingIds(MIRRORS, DIAGNOSE_SLICE, bucket));
  let extra = 0;
  for (const r of prevRows) {
    if (extra >= DIAGNOSE_SLICE) break;
    const failed = !r.ok || !r.reachable;
    if (failed && !diagnoseIds.has(r.id)) { diagnoseIds.add(r.id); extra++; }
  }
  // Keep the worst-case subrequest budget bounded even if many mirrors fail.
  while (diagnoseIds.size > DIAGNOSE_SLICE) {
    const first = diagnoseIds.values().next().value;
    diagnoseIds.delete(first);
  }

  const results = await pool(MIRRORS, async (m) => {
    const prev = prevById[m.id];
    const prevKinds = parseKindResults(prev);
    const kindCandidates = [{ kind: "raw", candidates: PROBE_CANDIDATES }];
    if (archiveIds.has(m.id)) kindCandidates.push(PROBE_KINDS[1]);
    if (webIds.has(m.id)) kindCandidates.push(PROBE_KINDS[2]);
    let r = await probeKinds(m, kindCandidates, {
      withSpeed: withSpeed && speedIds.has(m.id),
      allowDns: diagnoseIds.has(m.id),
    });
    const perKind = { ...(r.kindResults || {}) };
    // Carry the previous archive verdict forward when archive was not measured
    // in this pass (the full mirror still gets a fresh raw sample).
    if (!archiveIds.has(m.id) && prevKinds && prevKinds.archive) {
      perKind.archive = prevKinds.archive;
    }
    // Carry the previous web verdict forward when web was not probed this pass
    // (web rotates on its own slice; it is a soft kind, so its absence never
    // makes a download mirror look degraded).
    if (!webIds.has(m.id) && prevKinds && prevKinds.web) {
      perKind.web = prevKinds.web;
    }
    // Keep a proven DNS/blocked classification on kinds that failed again but
    // were outside this pass's DoH diagnosis slice.
    for (const k of Object.keys(perKind)) {
      const prevK = prevKinds && prevKinds[k];
      if (prevK && perKind[k] !== prevK) perKind[k] = preserveDiagnosis(perKind[k], prevK);
    }
    r = { ...r, ...aggregateKindResults(perKind, { softKinds: SOFT_KINDS }) };
    return { ...r, at: now };
  });

  for (const r of results) {
    if (r.id) await insertProbe(env.DB, r);
  }
  await aggregateHour(env.DB, hour, ids);
  await pruneRaw(env.DB, now - RAW_RETENTION_MS);
  return results;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    if (path === "/api/summary") {
      await initSchema(env.DB);
      // latestPerMirror only needs the newest row per mirror; a 24h window
      // covers every mirror the monitor touches every 5 minutes and avoids a
      // 72h table scan on every summary request.
      const hours = Math.max(1, Math.min(Number(url.searchParams.get("hours") || 24), 720));
      const since = Date.now() - hours * HOUR_MS;
      const rows = await latestPerMirror(env.DB, since);
      const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
      const list = MIRRORS.map((m) => {
        const p = byId[m.id];
        const v = probeView(p);
        return {
          id: m.id,
          name: m.name || m.host || m.id,
          host: m.host,
          network: m.network || "",
          region: m.region || "",
          style: m.style,
          kinds: m.kinds || [],
          sources: m.sources || [],
          baseline: m.baseline ? { status: m.baseline.status || "unknown", latencyMs: m.baseline.latencyMs || 0, speedBps: m.baseline.speedBps || 0 } : null,
          status: v.status,
          partial: v.partial,
          error: v.error,
          errorKind: v.errorKind,
          kindResults: v.kindResults,
          verification: "single",
          probe: p || null,
        };
      });
      const counts = { ok: 0, degraded: 0, partial: 0, throttled: 0, blocked: 0, failed: 0, unmeasured: 0, total: list.length };
      for (const m of list) {
        if (!m.probe) counts.unmeasured += 1;
        else if (m.status === "ok") counts.ok += 1;
        else if (m.status === "degraded") { counts.degraded += 1; counts.partial += 1; }
        else if (m.status === "throttled") counts.throttled += 1;
        else { counts.failed += 1; if (m.errorKind === "dns" || m.errorKind === "blocked") counts.blocked += 1; }
      }
      return json({ ok: true, generatedAt: Date.now(), hours, list, counts });
    }

    if (path === "/api/history") {
      const mirror = url.searchParams.get("mirror") || "";
      const hours = Math.max(1, Math.min(Number(url.searchParams.get("hours") || env.HISTORY_HOURS || 72), 720));
      const off = await offloadFetch(env, "/api/history?mirror=" + encodeURIComponent(mirror) + "&hours=" + hours);
      if (off) return json(off);
      await initSchema(env.DB);
      const since = Date.now() - hours * HOUR_MS;
      const rows = await hourlySummary(env.DB, since);
      const byMirror = {};
      for (const r of rows) {
        if (mirror && r.id !== mirror) continue;
        (byMirror[r.id] = byMirror[r.id] || []).push({
          hour: r.hour,
          samples: r.samples,
          ok: r.ok_samples,
          reachable: r.reachable_samples,
          throttled: r.throttle_samples,
          p50: r.p50_latency_ms,
          p95: r.p95_latency_ms,
          speed: r.avg_speed_bps,
        });
      }
      return json({ ok: true, mirror: mirror || null, hours, series: byMirror });
    }

    if (path === "/api/baseline") {
      await initSchema(env.DB);
      const nowMs = Date.now();
      const rows = await latestPerMirror(env.DB, nowMs - 24 * HOUR_MS);
      const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
      // Phase 3: per-mirror trend (Holt/EWMA over the last 24h of hourly
      // aggregates) and per-region crowd aggregates (region = CF-IPCountry).
      // Both are expensive scans, so cache the computed maps for 90s per isolate.
      const aux = await cachedAux("baseline-aux", async () => {
        const hourlyRows = await hourlySummary(env.DB, Date.now() - 24 * HOUR_MS);
        const seriesById = {};
        for (const h of hourlyRows) {
          if (!h || !h.id) continue;
          (seriesById[h.id] || (seriesById[h.id] = [])).push({
            hour: h.hour,
            samples: h.samples,
            okSamples: h.ok_samples,
            p50LatencyMs: h.p50_latency_ms,
            avgSpeedBps: h.avg_speed_bps,
          });
        }
        const regionRows = await userRegionStats(env.DB, Date.now() - 2 * 24 * HOUR_MS);
        const regionsById = {};
        for (const rg of regionRows) {
          if (!rg || !rg.id || !rg.region) continue;
          const samples = Number(rg.samples) || 0;
          if (samples < 1) continue;
          const reliability = Math.round(((Number(rg.okSamples) || 0) / samples) * 100) / 100;
          const lat = Number(rg.avgLatencyMs) || 0;
          if (!regionsById[rg.id]) regionsById[rg.id] = {};
          regionsById[rg.id][rg.region] = {
            samples: samples,
            reliability: reliability,
            latencyMs: lat > 0 ? Math.round(lat) : 0,
            latencyOk: lat > 0,
            speedOk: false,
            speedBps: 0,
            source: "crowd",
          };
        }
        return { seriesById, regionsById };
      });
      const seriesById = aux.seriesById;
      const regionsById = aux.regionsById;
      const baseline = MIRRORS.map((m) => {
        const p = byId[m.id];
        const v = probeView(p);
        const trend = computeTrend(seriesById[m.id]);
        const regions = regionsById[m.id];
        return {
          id: m.id,
          name: m.name || m.host || m.id,
          host: m.host,
          style: m.style,
          base: m.base,
          template: m.template || "",
          kinds: m.kinds || [],
          priority: m.priority || 50,
          sources: m.sources || [],
          // The monitor is ONE Cloudflare vantage: ok here is a single-point
          // precheck ("单点预检·待验证"), never the same evidence as the
          // multi-vantage Globalping baseline. verification carries that fact.
          status: v.status,
          partial: v.partial,
          verification: "single",
          error: v.error,
          errorKind: v.errorKind,
          cors: v.cors,
          note: v.partial ? v.error : (v.status === "degraded" || v.status === "failed" ? v.error : ""),
          kindResults: v.kindResults,
          latencyMs: v.latencyMs > 0 ? v.latencyMs : 0,
          speedBps: v.speedBps > 0 ? v.speedBps : 0,
          reliability: v.status === "ok" ? 1 : (v.partial ? 0.5 : 0),
          checkedAt: p ? p.at : 0,
          source: "monitor",
          trend: trend || undefined,
          regions: regions || undefined,
        };
      });
      return json({ ok: true, generatedAt: nowMs, source: "monitor", baseline });
    }

    if (path === "/api/mirrors") {
      await initSchema(env.DB);
      const rows = await latestPerMirror(env.DB, Date.now() - 24 * HOUR_MS);
      const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
      const mirrors = MIRRORS.map((m) => {
        const p = byId[m.id];
        const v = probeView(p);
        let hostname = "";
        try {
          hostname = new URL(m.base || m.homepage || ("https://" + m.host)).hostname;
        } catch (e) {
          hostname = m.host || "";
        }
        return {
          id: m.id,
          name: m.name || m.host || m.id,
          host: m.host,
          hostname,
          homepage: m.homepage || "",
          style: m.style,
          kinds: m.kinds || [],
          priority: m.priority || 50,
          network: m.network || "",
          region: m.region || "",
          deployment: (m.meta && m.meta.deployment) || "",
          note: (m.meta && m.meta.note) || "",
          status: v.status,
          partial: v.partial,
          error: v.error,
          errorKind: v.errorKind,
          cors: v.cors,
          kindResults: v.kindResults,
          verification: "single",
          latencyMs: v.latencyMs > 0 ? v.latencyMs : 0,
          speedBps: v.speedBps > 0 ? v.speedBps : 0,
          server: (p && p.server) || "",
          cfRay: (p && p.cfRay) || "",
          checkedAt: p ? p.at : 0,
        };
      });
      return json({ ok: true, generatedAt: Date.now(), mirrors });
    }

    if (path === "/api/export") {
      await initSchema(env.DB);
      const after = Number(url.searchParams.get("afterHour") || (await getWatermark(env.DB)));
      const rows = await env.DB
        .prepare(
          `SELECT mirror_id AS id, hour, samples, ok_samples, reachable_samples,
                  throttle_samples, p50_latency_ms, p95_latency_ms, avg_speed_bps
           FROM probe_hourly WHERE hour > ?1 ORDER BY hour ASC`,
        )
        .bind(after)
        .all();
      return json({ ok: true, afterHour: after, rows: rows.results || [] });
    }

    if (path === "/api/export/commit" && request.method === "POST") {
      await initSchema(env.DB);
      const token = request.headers.get("x-monitor-token") || "";
      if (!env.EXPORT_TOKEN || token !== env.EXPORT_TOKEN) {
        return json({ ok: false, error: "unauthorized" }, 403);
      }
      let body = {};
      try { body = await request.json(); } catch (e) { /* ignore */ }
      const hour = Number(body.hour);
      if (!Number.isFinite(hour) || hour <= 0) return json({ ok: false, error: "hour required" }, 400);
      await setWatermark(env.DB, hour);
      return json({ ok: true, hour });
    }

    if (path === "/__probe") {
      // Manual probe trigger (local dev has no cron scheduler). Query: ?speed=1
      // Gated by EXPORT_TOKEN so the public subdomain cannot be abused to burn
      // subrequests / egress. Callers send x-monitor-token.
      const token = request.headers.get("x-monitor-token") || "";
      if (!env.EXPORT_TOKEN || token !== env.EXPORT_TOKEN) {
        return json({ ok: false, error: "unauthorized" }, 403);
      }
      const withSpeed = url.searchParams.get("speed") === "1";
      const results = await runProbePass(env, withSpeed);
      const okCount = results.filter((r) => r.ok).length;
      const failed = results.filter((r) => r.reachable && !r.ok).length;
      const unreachable = results.filter((r) => !r.reachable).length;
      return json({ ok: true, probed: results.length, okCount, failed, unreachable, speed: withSpeed });
    }

    if (path === "/api/health") {
      return json({ ok: true, mirrors: MIRRORS.length, now: Date.now() });
    }

    // Visitor (browser-vantage) probe results uploaded from the console. A
    // fire-and-forget public endpoint: per-IP rate limited, field-sanitized,
    // never used to overwrite the authoritative baselines — only aggregated
    // (/api/user-stats) as an auxiliary signal (incl. the crowd's own
    // CT-suspect detections).
    if (path === "/api/probe-report" && request.method === "POST") {
      await initSchema(env.DB);
      const ip = request.headers.get("CF-Connecting-IP") || "";
      const rlProbe = await doRateOk(env, "probe-report", ip, 45, 3600 * 1000);
      if (rlProbe === false || (rlProbe === null && !uploadRateOk(ip))) {
        return json({ ok: false, error: "rate limited" }, 429);
      }
      let body;
      try { body = await request.json(); } catch (e) { return json({ ok: false, error: "invalid json" }, 400); }
      if (!body || !Array.isArray(body.reports) || body.reports.length === 0) {
        return json({ ok: false, error: "reports[] required" }, 400);
      }
      const now = Date.now();
      // Region comes from Cloudflare's geo header (country code), never the
      // client — the console cannot spoof a crowd region.
      const region = request.headers.get("CF-IPCountry") || "";
      const reports = body.reports.slice(0, 200).map((r) => sanitizeReport(r, now, region)).filter(Boolean);
      if (!reports.length) return json({ ok: false, error: "no valid reports" }, 400);
      const accepted = await insertUserProbes(env.DB, reports);
      return json({ ok: true, accepted }, 200, { "cache-control": "no-store" });
    }

    // Crowd-sourced aggregates over the visitor-probe lookback window. Used by
    // the console/status page as an auxiliary reference (sample size, p50/p95
    // latency, median speed, and the number of crowd CT-suspect detections).
    if (path === "/api/user-stats") {
      // Auxiliary crowd signal: 2 days of samples is plenty for a stable p50
      // and keeps the D1 rows_read quota low (the console polls this on every
      // load). Cap at 7 so a spammer cannot force a huge scan. Optional PHP
      // offload first, then a 90s in-isolate cache around the D1 scan.
      const days = Math.max(1, Math.min(Number(url.searchParams.get("days") || 2), 7));
      const off = await offloadFetch(env, "/api/user-stats?days=" + days);
      if (off) return json(off, 200, { "cache-control": "no-store" });
      await initSchema(env.DB);
      const payload = await cachedAux("user-stats:" + days, async () => {
        const since = Date.now() - days * 24 * 3600 * 1000;
        const rows = await userProbeStats(env.DB, since);
        return { ok: true, since, days, stats: aggregateUserStats(rows, since) };
      });
      return json(payload, 200, { "cache-control": "no-store" });
    }

    // Phase 3: anonymous download-result ingest (server-side ready; no client
    // wired yet). Per-IP rate limited, sanitized, stored in D1. Region comes
    // from Cloudflare's geo header (CF-IPCountry), never the client.
    if (path === "/api/ingest" && request.method === "POST") {
      await initSchema(env.DB);
      const ip = request.headers.get("CF-Connecting-IP") || "";
      const rlIngest = await doRateOk(env, "ingest", ip, 120, 3600 * 1000);
      if (rlIngest === false || (rlIngest === null && !ingestRateOk(ip))) {
        return json({ ok: false, error: "rate limited" }, 429, { "cache-control": "no-store" });
      }
      let body;
      try { body = await request.json(); } catch (e) { return json({ ok: false, error: "invalid json" }, 400); }
      if (!body || !Array.isArray(body.reports) || body.reports.length === 0) {
        return json({ ok: false, error: "reports[] required" }, 400);
      }
      const now = Date.now();
      const region = request.headers.get("CF-IPCountry") || "";
      const reports = body.reports.slice(0, 50).map((r) => sanitizeIngestReport(r, now, { region })).filter(Boolean);
      if (!reports.length) return json({ ok: false, error: "no valid reports" }, 400);
      const accepted = await insertDownloadReports(env.DB, reports);
      return json({ ok: true, accepted }, 200, { "cache-control": "no-store" });
    }

    // Aggregated anonymous download statistics (auxiliary signal).
    if (path === "/api/ingest-stats") {
      const days = Math.max(1, Math.min(Number(url.searchParams.get("days") || 2), 7));
      const off = await offloadFetch(env, "/api/ingest-stats?days=" + days);
      if (off) return json(off, 200, { "cache-control": "no-store" });
      await initSchema(env.DB);
      const payload = await cachedAux("ingest-stats:" + days, async () => {
        const since = Date.now() - days * 24 * 3600 * 1000;
        const rows = await downloadStats(env.DB, since);
        return { ok: true, since, days, stats: aggregateIngestStats(rows) };
      });
      return json(payload, 200, { "cache-control": "no-store" });
    }

    // Signed remote catalog distribution (KV, ETag/304; GitHub Releases is the
    // other channel). Put requires the monitor EXPORT_TOKEN bearer secret.
    if (path === "/api/catalog") {
      return handleCatalogRequest(request, env, url);
    }

    // Admin panel + overview API (token = EXPORT_TOKEN or ADMIN_TOKEN).
    if (path === "/__admin" || path === "/__admin/") {
      return new Response(adminHtml(), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY" },
      });
    }
    if (path === "/__api/admin/overview") {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request) });
      if (!adminAuthed(request, env)) {
        return json({ ok: false, error: "unauthorized" }, 403, { "cache-control": "no-store" });
      }
      return json(await adminOverview(env, MIRRORS, probeView), 200, { "cache-control": "no-store" });
    }

    if (path.startsWith("/api/")) {
      return json({ ok: false, error: "not found" }, 404);
    }

    // Everything else (/, /index.html, /app.js, /favicon.ico, ...) is a
    // static asset served from the public/ directory. ASSETS.fetch returns
    // 404 for unknown paths, so this is a safe fallback.
    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env, ctx) {
    // The second cron ("15 * * * *") runs the hourly speed pass; every other
    // run is latency-only. ctx.waitUntil keeps the probe alive past the return.
    const hour = new Date().getUTCHours();
    const minute = new Date().getUTCMinutes();
    const withSpeed = minute >= 15 && minute < 20;
    ctx.waitUntil(
      runProbePass(env, withSpeed).then(async (results) => {
        if (!Array.isArray(results)) return;
        const map = {};
        for (const r of results) map[r.id] = statusOfResult(r);
        await runAlertCheck(env, map);
      }),
    );
  },
};
