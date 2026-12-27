/*
 * Phase 3 pure helpers: trend prediction (EWMA/Holt), anonymous download
 * ingest sanitization + rate limiting + aggregation.
 *
 * Kept dependency-free (no D1 / fetch) so unit tests exercise them directly.
 */

// Per-IP download-ingest rate limit (separate from the crowd probe upload map).
const ingestRate = new Map();
const INGEST_PER_HOUR = 120;
const INGEST_PER_MIN = 30;

export function ingestRateOk(ip) {
  if (!ip) return false;
  const now = Date.now();
  const rec = ingestRate.get(ip);
  if (rec) {
    if (now - rec.winStart > 3600 * 1000) {
      ingestRate.set(ip, { winStart: now, n: 1, minStart: now, perMin: 1 });
      return true;
    }
    if (rec.n >= INGEST_PER_HOUR) return false;
    if (now - (rec.minStart || 0) > 60 * 1000) {
      rec.minStart = now;
      rec.perMin = 0;
    }
    rec.perMin = (rec.perMin || 0) + 1;
    if (rec.perMin > INGEST_PER_MIN) return false;
    rec.n += 1;
    return true;
  }
  ingestRate.set(ip, { winStart: now, n: 1, minStart: now, perMin: 1 });
  if (ingestRate.size > 5000) {
    for (const [k, v] of ingestRate) if (now - v.winStart > 2 * 3600 * 1000) ingestRate.delete(k);
  }
  return true;
}

/**
 * Sanitize one anonymous download-result report. Returns null when unusable.
 * Fields: mirrorId, at, ok, latencyMs (optional), bytes (optional), source,
 * error. Region is always supplied by the server (CF-IPCountry), never the
 * client.
 */
export function sanitizeIngestReport(r, now, opts = {}) {
  if (!r || typeof r !== "object") return null;
  const mirrorId = typeof r.mirrorId === "string" ? r.mirrorId.trim() : "";
  if (!mirrorId || mirrorId.length > 80 || !/^[a-z0-9][a-z0-9._-]*$/.test(mirrorId)) return null;
  const at = Number(r.at);
  if (!Number.isFinite(at) || at < now - 24 * 3600 * 1000 || at > now + 3600 * 1000) return null;
  const ok = !!r.ok;
  const latencyMs = Number.isFinite(r.latencyMs) && r.latencyMs >= 0 && r.latencyMs <= 300000 ? Math.round(r.latencyMs) : null;
  const bytes = Number.isFinite(r.bytes) && r.bytes >= 0 && r.bytes <= 10 * 1024 * 1024 * 1024 ? Math.floor(r.bytes) : 0;
  const error = typeof r.error === "string" ? r.error.slice(0, 200) : "";
  const source = typeof r.source === "string" ? r.source.slice(0, 24).replace(/[^A-Za-z0-9_.-]/g, "") : "";
  const region = typeof opts.region === "string" ? opts.region.slice(0, 8).replace(/[^A-Za-z0-9_-]/g, "") : "";
  return { mirrorId, at, ok, latencyMs, bytes, region, source, error };
}

function pct(arr, p) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))));
  return s[idx];
}

/** Aggregate anonymous download reports into per-mirror stats. */
export function aggregateIngestStats(rows) {
  const byId = new Map();
  for (const r of rows || []) {
    const id = r.id || r.mirrorId;
    if (!id) continue;
    let g = byId.get(id);
    if (!g) { g = { mirrorId: id, samples: 0, ok: 0, lats: [], bytes: 0 }; byId.set(id, g); }
    g.samples += 1;
    if (r.ok) g.ok += 1;
    if (r.latencyMs > 0) g.lats.push(r.latencyMs);
    if (r.bytes > 0) g.bytes += r.bytes;
  }
  const out = [];
  for (const g of byId.values()) {
    out.push({
      mirrorId: g.mirrorId,
      samples: g.samples,
      okRate: g.samples ? Math.round((g.ok / g.samples) * 100) / 100 : 0,
      p50LatencyMs: pct(g.lats, 50),
      avgBytes: g.samples ? Math.round(g.bytes / g.samples) : 0,
    });
  }
  out.sort((a, b) => b.samples - a.samples);
  return out;
}

/**
 * Simple second-order EWMA (Holt) trend over hourly series.
 * series rows: { hour, samples, okSamples, p50LatencyMs, avgSpeedBps }.
 * Returns null when there is no usable sample. direction is derived from the
 * reliability slope: improving / degrading / stable.
 */
export function computeTrend(series, opts = {}) {
  const alpha = Number.isFinite(opts.alpha) ? opts.alpha : 0.5;
  const beta = Number.isFinite(opts.beta) ? opts.beta : 0.3;
  const eps = Number.isFinite(opts.eps) ? opts.eps : 0.01;
  const rows = (series || [])
    .filter((r) => r && r.samples > 0)
    .slice()
    .sort((a, b) => (a.hour || 0) - (b.hour || 0));
  if (!rows.length) return null;

  let level = null;
  let slope = 0;
  let ewmaLat = 0, latValid = false;
  let ewmaSpeed = 0, spdValid = false;
  for (const r of rows) {
    const ok = r.okSamples != null ? r.okSamples : (r.ok || 0);
    const rel = Math.max(0, Math.min(1, ok / r.samples));
    if (level === null) {
      level = rel;
      slope = 0;
    } else {
      const prev = level;
      level = alpha * rel + (1 - alpha) * (level + slope);
      slope = beta * (level - prev) + (1 - beta) * slope;
    }
    const lat = r.p50LatencyMs != null ? r.p50LatencyMs : (r.latencyMs || 0);
    if (lat > 0) {
      ewmaLat = latValid ? alpha * lat + (1 - alpha) * ewmaLat : lat;
      latValid = true;
    }
    const spd = r.avgSpeedBps != null ? r.avgSpeedBps : (r.speedBps || 0);
    if (spd > 0) {
      ewmaSpeed = spdValid ? alpha * spd + (1 - alpha) * ewmaSpeed : spd;
      spdValid = true;
    }
  }
  const direction = slope > eps ? "improving" : slope < -eps ? "degrading" : "stable";
  return {
    direction,
    reliability: Math.round(level * 1000) / 1000,
    reliabilitySlope: Math.round(slope * 1000) / 1000,
    ewmaLatencyMs: latValid ? Math.round(ewmaLat) : 0,
    ewmaSpeedBps: spdValid ? Math.round(ewmaSpeed) : 0,
    samples: rows.length,
  };
}
