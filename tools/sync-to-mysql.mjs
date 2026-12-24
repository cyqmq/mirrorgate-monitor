/*
 * Export D1 into MySQL (long-term archive + mirror metadata).
 *
 * This is the "free route" MySQL step: the Worker cannot write MySQL directly
 * (no Hyperdrive on the free plan), so this script runs on a machine with Node
 * (or GitHub Actions, see .github/workflows/archive.yml). It pulls:
 *   - /api/mirrors  -> mirror metadata (domain / style / cloud / IP / status)
 *   - /api/export   -> un-exported hourly aggregates
 * then upserts into MySQL and commits the watermark back.
 *
 * Env vars (see .env.example):
 *   MONITOR_API        e.g. https://ms.clc.ccwu.cc
 *   EXPORT_TOKEN       matches the Worker's EXPORT_TOKEN secret
 *   MYSQL_HOST / MYSQL_PORT / MYSQL_USER / MYSQL_PASSWORD / MYSQL_DATABASE
 *   MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL  default "1" (MySQL 8.x caching_sha2)
 *   MYSQL_SSL          "1" to connect over TLS
 *
 *   node tools/sync-to-mysql.mjs [--dry-run]
 */
import { resolve4, resolve6 } from "node:dns/promises";
import mysql from "mysql2/promise";

const api = process.env.MONITOR_API;
const token = process.env.EXPORT_TOKEN;
const dryRun = process.argv.includes("--dry-run");

if (!api || !token) {
  console.error("MONITOR_API and EXPORT_TOKEN are required");
  process.exit(1);
}

const conn = await mysql.createConnection({
  host: process.env.MYSQL_HOST,
  port: Number(process.env.MYSQL_PORT || 3306),
  user: process.env.MYSQL_USER,
  password: process.env.MYSQL_PASSWORD,
  database: process.env.MYSQL_DATABASE,
  multipleStatements: true,
  supportBigNumbers: true,
  // MySQL 8.x default caching_sha2_password without TLS needs the server's RSA
  // public key to be retrievable. Only disable with MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL=0
  // when you have TLS (MYSQL_SSL=1) or use a different auth plugin.
  allowPublicKeyRetrieval: process.env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL !== "0",
  ssl: process.env.MYSQL_SSL === "1" ? { rejectUnauthorized: false } : undefined,
});

// ---- hourly performance archive ----
await conn.query(`
  CREATE TABLE IF NOT EXISTS mirrorgate_monitor_hourly (
    mirror_id VARCHAR(96) NOT NULL,
    hour BIGINT NOT NULL,
    samples INT NOT NULL DEFAULT 0,
    ok_samples INT NOT NULL DEFAULT 0,
    reachable_samples INT NOT NULL DEFAULT 0,
    throttle_samples INT NOT NULL DEFAULT 0,
    p50_latency_ms INT NULL,
    p95_latency_ms INT NULL,
    avg_speed_bps BIGINT NULL,
    PRIMARY KEY (mirror_id, hour)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
`);

// ---- mirror metadata archive ----
await conn.query(`
  CREATE TABLE IF NOT EXISTS mirrorgate_monitor_mirrors (
    mirror_id VARCHAR(96) NOT NULL,
    name VARCHAR(190) NOT NULL DEFAULT '',
    host VARCHAR(255) NOT NULL DEFAULT '',
    hostname VARCHAR(255) NOT NULL DEFAULT '',
    homepage VARCHAR(255) NOT NULL DEFAULT '',
    style VARCHAR(24) NOT NULL DEFAULT '',
    kinds TEXT,
    priority INT NOT NULL DEFAULT 50,
    network VARCHAR(64) NOT NULL DEFAULT '',
    region VARCHAR(64) NOT NULL DEFAULT '',
    deployment VARCHAR(190) NOT NULL DEFAULT '',
    note VARCHAR(255) NOT NULL DEFAULT '',
    server_header TEXT,
    cf_ray TEXT,
    ips TEXT,
    dns_at BIGINT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'unknown',
    latency_ms INT NULL,
    speed_bps BIGINT NULL,
    checked_at BIGINT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (mirror_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
`);

const now = Date.now();

// ---- mirror metadata ----
const mm = await fetch(api + "/api/mirrors", { headers: { "x-monitor-token": token } });
const mirrorsData = await mm.json();
if (!mirrorsData.ok) throw new Error("mirrors fetch failed: " + JSON.stringify(mirrorsData));
const mirrors = mirrorsData.mirrors || [];
console.log("mirrors:", mirrors.length);

async function resolveIps(hostname) {
  if (!hostname) return [];
  const out = new Set();
  try {
    const a = await resolve4(hostname);
    a.forEach((ip) => out.add(ip));
  } catch (e) { /* no A */ }
  try {
    const aaaa = await resolve6(hostname);
    aaaa.forEach((ip) => out.add(ip));
  } catch (e) { /* no AAAA */ }
  return [...out].slice(0, 8);
}

if (!dryRun) {
  const values = [];
  for (const m of mirrors) {
    const ips = await resolveIps(m.hostname);
    values.push([
      m.id, m.name || "", m.host || "", m.hostname || "", m.homepage || "",
      m.style || "", JSON.stringify(m.kinds || []), m.priority || 50,
      m.network || "", m.region || "", m.deployment || "", m.note || "",
      m.server || null, m.cfRay || null, JSON.stringify(ips) || null,
      ips.length ? now : null, m.status || "unknown",
      m.latencyMs || null, m.speedBps || null, m.checkedAt || null, now,
    ]);
  }
  if (values.length) {
    await conn.query(
      `INSERT INTO mirrorgate_monitor_mirrors
         (mirror_id, name, host, hostname, homepage, style, kinds, priority,
          network, region, deployment, note, server_header, cf_ray, ips, dns_at,
          status, latency_ms, speed_bps, checked_at, updated_at)
       VALUES ?
       ON DUPLICATE KEY UPDATE
         name = VALUES(name), host = VALUES(host), hostname = VALUES(hostname),
         homepage = VALUES(homepage), style = VALUES(style), kinds = VALUES(kinds),
         priority = VALUES(priority), network = VALUES(network), region = VALUES(region),
         deployment = VALUES(deployment), note = VALUES(note),
         server_header = VALUES(server_header), cf_ray = VALUES(cf_ray),
         ips = VALUES(ips), dns_at = VALUES(dns_at), status = VALUES(status),
         latency_ms = VALUES(latency_ms), speed_bps = VALUES(speed_bps),
         checked_at = VALUES(checked_at), updated_at = VALUES(updated_at)`,
      [values],
    );
    console.log("mirrors upserted:", values.length);
  }
}

// ---- hourly performance ----
const exp = await fetch(api + "/api/export", { headers: { "x-monitor-token": token } });
const data = await exp.json();
if (!data.ok) throw new Error("export failed: " + JSON.stringify(data));
const rows = data.rows || [];
console.log("un-exported rows:", rows.length, "afterHour:", data.afterHour);

if (rows.length && !dryRun) {
  const values = [];
  for (const r of rows) {
    values.push([
      r.id, r.hour, r.samples, r.ok_samples, r.reachable_samples, r.throttle_samples,
      r.p50_latency_ms, r.p95_latency_ms, r.avg_speed_bps,
    ]);
  }
  await conn.query(
    `INSERT INTO mirrorgate_monitor_hourly
       (mirror_id, hour, samples, ok_samples, reachable_samples, throttle_samples,
        p50_latency_ms, p95_latency_ms, avg_speed_bps)
     VALUES ?
     ON DUPLICATE KEY UPDATE
       samples = VALUES(samples), ok_samples = VALUES(ok_samples),
       reachable_samples = VALUES(reachable_samples), throttle_samples = VALUES(throttle_samples),
       p50_latency_ms = VALUES(p50_latency_ms), p95_latency_ms = VALUES(p95_latency_ms),
       avg_speed_bps = VALUES(avg_speed_bps)`,
    [values],
  );
}

// Commit the latest exported hour so we never re-pull the same window.
const maxHour = rows.reduce((m, r) => Math.max(m, r.hour), data.afterHour);
if (!dryRun && maxHour > data.afterHour) {
  const c = await fetch(api + "/api/export/commit", {
    method: "POST",
    headers: { "content-type": "application/json", "x-monitor-token": token },
    body: JSON.stringify({ hour: maxHour }),
  });
  const cj = await c.json();
  if (!cj.ok) throw new Error("commit failed: " + JSON.stringify(cj));
}
await conn.end();
console.log(dryRun ? "dry-run complete" : "synced mirrors + hourly, committed up to hour " + maxHour);
