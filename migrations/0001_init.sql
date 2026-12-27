-- Monitor station schema (Cloudflare D1).
-- probes holds every latency/speed sample; probe_hourly holds rolling 1-hour
-- aggregates used by the trend charts (kept for 90 days).

CREATE TABLE IF NOT EXISTS probes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mirror_id TEXT NOT NULL,
  at INTEGER NOT NULL,          -- epoch ms
  ok INTEGER NOT NULL,
  reachable INTEGER NOT NULL,
  throttled INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER,           -- null when unreachable
  speed_bps INTEGER,            -- 0 when not sampled this round
  status INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  error_kind TEXT NOT NULL DEFAULT '',
  kinds_json TEXT NOT NULL DEFAULT '',
  server TEXT NOT NULL DEFAULT '',
  cf_ray TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_probes_mirror_at ON probes (mirror_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_probes_at ON probes (at DESC);

CREATE TABLE IF NOT EXISTS probe_hourly (
  mirror_id TEXT NOT NULL,
  hour INTEGER NOT NULL,        -- epoch ms truncated to the hour
  samples INTEGER NOT NULL,
  ok_samples INTEGER NOT NULL,
  reachable_samples INTEGER NOT NULL,
  throttle_samples INTEGER NOT NULL,
  p50_latency_ms INTEGER,
  p95_latency_ms INTEGER,
  avg_speed_bps INTEGER,
  PRIMARY KEY (mirror_id, hour)
);

-- Archive sync watermark: the latest hour already exported to MySQL.
CREATE TABLE IF NOT EXISTS archive_watermark (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);


-- Phase 3: anonymous download-result ingest (auxiliary signal).
CREATE TABLE IF NOT EXISTS download_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mirror_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  latency_ms INTEGER,
  bytes INTEGER NOT NULL DEFAULT 0,
  region TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_download_reports_mirror_at ON download_reports (mirror_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_download_reports_at ON download_reports (at DESC);
