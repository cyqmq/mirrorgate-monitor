/*
 * Crowd-sourced visitor probe upload: sanitization, per-IP rate limiting and
 * aggregation. Pure helpers (no D1 / network), kept out of index.js so they
 * unit-test without importing the JSON catalog (which Node needs an import
 * attribute for).
 */

// Per-IP upload rate limiting (per Worker instance; good enough to blunt abuse,
// not a hard quota). In-memory Map: no KV namespace needed for a public
// fire-and-forget endpoint. The key is the raw connection IP (used only for the
// rate limit, never persisted or exposed).
const uploadRate = new Map();
const UPLOAD_RATE_MAX = 45; // reports per IP per hour (a one-click run is ~39)
const UPLOAD_RATE_BURST = 90; // per minute: generous enough for one real batch
// (~39 reports over a few seconds) while capping a continuous spammer.

export function uploadRateOk(ip) {
  if (!ip) return false;
  const now = Date.now();
  const rec = uploadRate.get(ip);
  if (rec) {
    if (now - rec.winStart > 3600 * 1000) {
      uploadRate.set(ip, { winStart: now, n: 1, minStart: now, perMin: 1 });
      return true;
    }
    if (rec.n >= UPLOAD_RATE_MAX) return false;
    if (now - (rec.minStart || 0) > 60 * 1000) {
      rec.minStart = now;
      rec.perMin = 0;
    }
    rec.perMin = (rec.perMin || 0) + 1;
    if (rec.perMin > UPLOAD_RATE_BURST) return false;
    rec.n += 1;
    return true;
  }
  uploadRate.set(ip, { winStart: now, n: 1, minStart: now, perMin: 1 });
  // Opportunistic cleanup so the map does not grow unbounded.
  if (uploadRate.size > 5000) {
    for (const [k, v] of uploadRate) if (now - v.winStart > 2 * 3600 * 1000) uploadRate.delete(k);
  }
  return true;
}

/** Normalize one uploaded report; returns null when the report is unusable. */
export function sanitizeReport(r, now, region = "") {
  if (!r || typeof r !== "object") return null;
  const mirrorId = typeof r.mirrorId === "string" ? r.mirrorId.trim() : "";
  if (!mirrorId || mirrorId.length > 80 || !/^[a-z0-9][a-z0-9._-]*$/.test(mirrorId)) return null;
  const at = Number.isFinite(r.at) ? r.at : Number(r.at);
  if (!Number.isFinite(at) || at < now - 7 * 24 * 3600 * 1000 || at > now + 3600 * 1000) return null;
  const ok = !!r.ok;
  const reachable = !!r.reachable;
  const throttled = !!r.throttled;
  // Physical outliers are dropped instead of polluting the crowd baseline: a
  // sub-millisecond latency or a multi-Gbps "speed" is not a real browser
  // measurement (and is exactly what a spammer would forge to skew a mirror).
  const latencyMs = Number.isFinite(r.latencyMs) && r.latencyMs >= 1 && r.latencyMs <= 300000 ? Math.round(r.latencyMs) : null;
  const speedBps = Number.isFinite(r.speedBps) && r.speedBps > 0 && r.speedBps <= 5e9 ? Math.round(r.speedBps) : 0;
  const status = Number.isInteger(r.status) ? r.status : 0;
  const connFailed = !!r.connFailed;
  const ctSuspect = !!r.ctSuspect;
  const error = typeof r.error === "string" ? r.error.slice(0, 300) : "";
  // Region comes from the server (Cloudflare CF-IPCountry), never the client.
  const cleanRegion = typeof region === "string" ? region.slice(0, 8).replace(/[^A-Za-z0-9_-]/g, "") : "";
  return { mirrorId, at, ok, reachable, throttled, latencyMs, speedBps, status, connFailed, ctSuspect, region: cleanRegion, error };
}

/** Aggregate visitor reports into per-mirror stats (samples, p50/p95, median). */
export function aggregateUserStats(rows) {
  const byId = new Map();
  for (const r of rows) {
    let g = byId.get(r.id);
    if (!g) {
      g = { mirrorId: r.id, samples: 0, ok: 0, reachable: 0, throttled: 0, ctSuspect: 0, lats: [], speeds: [], regions: new Map() };
      byId.set(r.id, g);
    }
    g.samples += 1;
    if (r.ok) g.ok += 1;
    if (r.reachable) g.reachable += 1;
    if (r.throttled) g.throttled += 1;
    if (r.ctSuspect) g.ctSuspect += 1;
    if (r.latencyMs > 0) g.lats.push(r.latencyMs);
    if (r.speedBps > 0) g.speeds.push(r.speedBps);
    const reg = (r.region || "").slice(0, 8) || "?";
    let rg = g.regions.get(reg);
    if (!rg) { rg = { samples: 0, ok: 0, reachable: 0, lats: [] }; g.regions.set(reg, rg); }
    rg.samples += 1;
    if (r.ok) rg.ok += 1;
    if (r.reachable) rg.reachable += 1;
    if (r.latencyMs > 0) rg.lats.push(r.latencyMs);
  }
  function pct(arr, p) {
    if (!arr.length) return 0;
    let s = arr.slice().sort((a, b) => a - b);
    // Winsorize to [P1, P99]: the median already resists a minority of
    // extremes, but p95 does not — a single forged 300s latency or 5Gbps
    // "speed" would otherwise pull it away. A spammer needs >1% of samples to
    // move the trim, and the per-IP hourly cap bounds that.
    if (s.length >= 5) {
      const lo = s[Math.max(0, Math.floor((s.length - 1) * 0.01))];
      const hi = s[Math.min(s.length - 1, Math.ceil((s.length - 1) * 0.99))];
      s = s.map((v) => Math.min(hi, Math.max(lo, v))).sort((a, b) => a - b);
    }
    const idx = Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))));
    return s[idx];
  }
  const out = [];
  for (const g of byId.values()) {
    const regions = {};
    for (const [reg, rg] of g.regions.entries()) {
      if (rg.samples < 1) continue;
      regions[reg] = {
        samples: rg.samples,
        okRate: Math.round((rg.ok / rg.samples) * 100) / 100,
        reachableRate: Math.round((rg.reachable / rg.samples) * 100) / 100,
        p50LatencyMs: pct(rg.lats, 50),
      };
    }
    out.push({
      mirrorId: g.mirrorId,
      samples: g.samples,
      okRate: g.samples ? Math.round((g.ok / g.samples) * 100) / 100 : 0,
      reachableRate: g.samples ? Math.round((g.reachable / g.samples) * 100) / 100 : 0,
      throttled: g.throttled,
      ctSuspect: g.ctSuspect,
      p50LatencyMs: pct(g.lats, 50),
      p95LatencyMs: pct(g.lats, 95),
      medianSpeedBps: pct(g.speeds, 50),
      regions,
    });
  }
  out.sort((a, b) => b.samples - a.samples);
  return out;
}
