/*
 * D1 access helpers. All functions are tiny and read/write only the tables in
 * migrations/0001_init.sql. The schema is inlined here (wrangler cannot import
 * .sql?raw); migrations/0001_init.sql stays for `wrangler d1 execute`.
 */

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS probes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mirror_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    reachable INTEGER NOT NULL,
    throttled INTEGER NOT NULL DEFAULT 0,
    latency_ms INTEGER,
    speed_bps INTEGER,
    status INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    error_kind TEXT NOT NULL DEFAULT '',
    kinds_json TEXT NOT NULL DEFAULT '',
    server TEXT NOT NULL DEFAULT '',
    cf_ray TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS idx_probes_mirror_at ON probes (mirror_id, at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_probes_at ON probes (at DESC)`,
  `CREATE TABLE IF NOT EXISTS probe_hourly (
    mirror_id TEXT NOT NULL,
    hour INTEGER NOT NULL,
    samples INTEGER NOT NULL,
    ok_samples INTEGER NOT NULL,
    reachable_samples INTEGER NOT NULL,
    throttle_samples INTEGER NOT NULL,
    p50_latency_ms INTEGER,
    p95_latency_ms INTEGER,
    avg_speed_bps INTEGER,
    PRIMARY KEY (mirror_id, hour)
  )`,
  `CREATE TABLE IF NOT EXISTS archive_watermark (
    key TEXT PRIMARY KEY,
    value INTEGER NOT NULL
  )`,
  // Crowd-sourced visitor probe results uploaded from the console (the browser
  // vantage): every user's one-click speed-test result, kept as a complement to
  // the authoritative monitor/Globalping baselines. Never used to overwrite the
  // authority — only aggregated (user-stats) as an auxiliary signal (e.g. the
  // crowd's own CT-suspect detections).
  `CREATE TABLE IF NOT EXISTS user_probe_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mirror_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    reachable INTEGER NOT NULL,
    throttled INTEGER NOT NULL DEFAULT 0,
    latency_ms INTEGER,
    speed_bps INTEGER,
    status INTEGER NOT NULL DEFAULT 0,
    conn_failed INTEGER NOT NULL DEFAULT 0,
    ct_suspect INTEGER NOT NULL DEFAULT 0,
    region TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS idx_user_probe_mirror_at ON user_probe_reports (mirror_id, at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_user_probe_at ON user_probe_reports (at DESC)`,
  // Anonymous download-result ingest (Phase 3): success/failure, latency, bytes,
  // mirror id. Region comes from CF-IPCountry. Auxiliary signal only.
  `CREATE TABLE IF NOT EXISTS download_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mirror_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    latency_ms INTEGER,
    bytes INTEGER NOT NULL DEFAULT 0,
    region TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS idx_download_reports_mirror_at ON download_reports (mirror_id, at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_download_reports_at ON download_reports (at DESC)`,
];

// Probes deployed before the server/cf_ray columns existed need a one-off ALTER.
// Guarded by PRAGMA so it is a no-op once present.
async function ensureProbeColumns(db) {
  const info = await db.prepare(`PRAGMA table_info(probes)`).all();
  const names = new Set((info.results || []).map((c) => c.name));
  for (const [col, def] of [
    ["server", "TEXT NOT NULL DEFAULT ''"],
    ["cf_ray", "TEXT NOT NULL DEFAULT ''"],
    ["error_kind", "TEXT NOT NULL DEFAULT ''"],
    ["kinds_json", "TEXT NOT NULL DEFAULT ''"],
  ]) {
    if (!names.has(col)) {
      await db.prepare(`ALTER TABLE probes ADD COLUMN ${col} ${def}`).run();
    }
  }
}

// Visitor-probe rows deployed before the region column need a one-off ALTER too.
async function ensureUserProbeColumns(db) {
  const info = await db.prepare(`PRAGMA table_info(user_probe_reports)`).all();
  const names = new Set((info.results || []).map((c) => c.name));
  if (!names.has("region")) {
    await db.prepare(`ALTER TABLE user_probe_reports ADD COLUMN region TEXT NOT NULL DEFAULT ''`).run();
  }
}

export async function initSchema(db) {
  for (const sql of SCHEMA_STATEMENTS) {
    await db.prepare(sql).run();
  }
  await ensureProbeColumns(db);
  await ensureUserProbeColumns(db);
}

export async function insertProbe(db, p) {
  await db
    .prepare(
      `INSERT INTO probes (mirror_id, at, ok, reachable, throttled, latency_ms, speed_bps, status, error, error_kind, kinds_json, server, cf_ray)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`,
    )
    .bind(
      p.id,
      p.at,
      p.ok ? 1 : 0,
      p.reachable ? 1 : 0,
      p.throttled ? 1 : 0,
      p.latencyMs || null,
      p.speedBps || 0,
      p.status || 0,
      p.error || "",
      p.errorKind || "",
      p.kindResults ? JSON.stringify(p.kindResults) : (p.kindsJson || ""),
      p.server || "",
      p.cfRay || "",
    )
    .run();
}

/**
 * Latest probe per mirror, optionally restricted to a lookback window.
 *
 * The GROUP BY mirror_id HAVING at = MAX(at) pattern makes the planner prefer
 * the covering index idx_probes_mirror_at and scan EVERY index entry, so the
 * `at >= since` window never actually bounds the scan — a single call reads the
 * whole probes index (~1.6M rows over 72h retention). That is what blew the D1
 * free-plan rows_read quota (the cron runs this every 5 minutes).
 *
 * Forcing idx_probes_at turns it into a window-bounded SEARCH (at > ?), so a
 * 60-minute cron window reads ~1k rows instead of the full index. Measured in
 * a 1.6M-row local repro: 119ms full scan -> 1.1ms bounded (24h -> 24.8ms).
 */
export async function latestPerMirror(db, sinceMs) {
  const rows = await db
    .prepare(
      `SELECT mirror_id AS id, at, ok, reachable, throttled,
              latency_ms AS latencyMs, speed_bps AS speedBps, status, error,
              error_kind AS errorKind, kinds_json AS kindsJson,
              server, cf_ray AS cfRay
       FROM probes INDEXED BY idx_probes_at
       WHERE at >= ?1
       GROUP BY mirror_id
       HAVING at = MAX(at)`,
    )
    .bind(sinceMs)
    .all();
  return rows.results || [];
}

/** Hourly aggregates within a window (used by the trend charts). */
export async function hourlySummary(db, sinceMs) {
  const rows = await db
    .prepare(
      `SELECT mirror_id AS id, hour, samples, ok_samples, reachable_samples,
              throttle_samples, p50_latency_ms, p95_latency_ms, avg_speed_bps
       FROM probe_hourly
       WHERE hour >= ?1
       ORDER BY hour ASC`,
    )
    .bind(sinceMs)
    .all();
  return rows.results || [];
}

/** Latest watermarked export hour. */
export async function getWatermark(db) {
  const row = await db.prepare(`SELECT value FROM archive_watermark WHERE key = 'exported_hour'`).first();
  return row && row.value ? row.value : 0;
}

export async function setWatermark(db, value) {
  await db
    .prepare(`INSERT INTO archive_watermark (key, value) VALUES ('exported_hour', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1`)
    .bind(value)
    .run();
}

/** Delete raw probes older than the retention window. */
export async function pruneRaw(db, beforeMs) {
  await db.prepare(`DELETE FROM probes WHERE at < ?1`).bind(beforeMs).run();
}

/** Batch-insert visitor (browser vantage) probe reports. Runs in a transaction. */
export async function insertUserProbes(db, reports) {
  const stmt = db.prepare(
    `INSERT INTO user_probe_reports
       (mirror_id, at, ok, reachable, throttled, latency_ms, speed_bps, status, conn_failed, ct_suspect, region, error)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
  );
  let accepted = 0;
  await db.batch(
    reports.map((r) =>
      stmt.bind(
        r.mirrorId,
        r.at,
        r.ok ? 1 : 0,
        r.reachable ? 1 : 0,
        r.throttled ? 1 : 0,
        r.latencyMs || null,
        r.speedBps || 0,
        r.status || 0,
        r.connFailed ? 1 : 0,
        r.ctSuspect ? 1 : 0,
        r.region || "",
        r.error || "",
      ),
    ),
  );
  return reports.length;
}

/** Crowd-sourced aggregates within a lookback (visitor-vantage results). */
export async function userProbeStats(db, sinceMs) {
  const rows = await db
    .prepare(
      `SELECT mirror_id AS id, at, ok, reachable, throttled,
              latency_ms AS latencyMs, speed_bps AS speedBps, conn_failed AS connFailed,
              ct_suspect AS ctSuspect, region
       FROM user_probe_reports
       WHERE at >= ?1`,
    )
    .bind(sinceMs)
    .all();
  return rows.results || [];
}

/** Per-mirror, per-region crowd aggregates (bounded grouped scan). */
export async function userRegionStats(db, sinceMs) {
  const rows = await db
    .prepare(
      `SELECT mirror_id AS id, region, COUNT(*) AS samples,
              SUM(ok) AS okSamples,
              AVG(CASE WHEN latency_ms > 0 THEN latency_ms END) AS avgLatencyMs
       FROM user_probe_reports
       WHERE at >= ?1 AND region != ''
       GROUP BY mirror_id, region`,
    )
    .bind(sinceMs)
    .all();
  return rows.results || [];
}

/** Insert anonymous download-result reports (Phase 3 ingest). */
export async function insertDownloadReports(db, reports) {
  const stmt = db.prepare(
    `INSERT INTO download_reports (mirror_id, at, ok, latency_ms, bytes, region, source, error)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
  );
  await db.batch(
    reports.map((r) =>
      stmt.bind(
        r.mirrorId,
        r.at,
        r.ok ? 1 : 0,
        r.latencyMs == null ? null : r.latencyMs,
        r.bytes || 0,
        r.region || "",
        r.source || "",
        r.error || "",
      ),
    ),
  );
  return reports.length;
}

/** Download-result rows within a lookback for aggregation. */
export async function downloadStats(db, sinceMs) {
  const rows = await db
    .prepare(
      `SELECT mirror_id AS id, at, ok, latency_ms AS latencyMs, bytes
       FROM download_reports
       WHERE at >= ?1`,
    )
    .bind(sinceMs)
    .all();
  return rows.results || [];
}
