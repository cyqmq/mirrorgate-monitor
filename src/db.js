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
];

// Probes deployed before the server/cf_ray columns existed need a one-off ALTER.
// Guarded by PRAGMA so it is a no-op once present.
async function ensureProbeColumns(db) {
  const info = await db.prepare(`PRAGMA table_info(probes)`).all();
  const names = new Set((info.results || []).map((c) => c.name));
  for (const [col, def] of [["server", "TEXT NOT NULL DEFAULT ''"], ["cf_ray", "TEXT NOT NULL DEFAULT ''"]]) {
    if (!names.has(col)) {
      await db.prepare(`ALTER TABLE probes ADD COLUMN ${col} ${def}`).run();
    }
  }
}

export async function initSchema(db) {
  for (const sql of SCHEMA_STATEMENTS) {
    await db.prepare(sql).run();
  }
  await ensureProbeColumns(db);
}

export async function insertProbe(db, p) {
  await db
    .prepare(
      `INSERT INTO probes (mirror_id, at, ok, reachable, throttled, latency_ms, speed_bps, status, error, server, cf_ray)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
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
      p.server || "",
      p.cfRay || "",
    )
    .run();
}

/** Latest probe per mirror, optionally restricted to a lookback window. */
export async function latestPerMirror(db, sinceMs) {
  const rows = await db
    .prepare(
      `SELECT mirror_id AS id, at, ok, reachable, throttled,
              latency_ms AS latencyMs, speed_bps AS speedBps, status, error,
              server, cf_ray AS cfRay
       FROM probes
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
