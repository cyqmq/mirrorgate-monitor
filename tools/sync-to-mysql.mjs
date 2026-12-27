/*
 * Export D1 into MySQL (long-term archive + mirror metadata).
 *
 * This is the "free route" MySQL step: the Worker cannot write MySQL directly
 * (no Hyperdrive on the free plan), so this script runs on a machine with Node
 * (or GitHub Actions, see .github/workflows/archive.yml). It pulls:
 *   - /api/mirrors  -> mirror metadata (domain / style / cloud / ASN / status)
 *   - /api/export   -> un-exported hourly aggregates
 * then upserts into MySQL and commits the watermark back.
 *
 * Metadata policy (per the operator):
 *   - Mirror stations deployed on Cloudflare have no fixed geo/IP (anycast),
 *     so their IP/ASN is NOT archived; only probe-side geo (cf-ray colo) is.
 *   - For other mirrors, the full IP is NOT stored; only the owning network
 *     (ASN + org) is tracked.
 *   - Probe-side geo/network (the Cloudflare edge colo that ran the probe) is
 *     archived as probe_colo.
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
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve4, resolve6 } from "node:dns/promises";
import { fileURLToPath } from "node:url";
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

// ---- mirror metadata archive (ASN-based, no raw IP) ----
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
    cloud VARCHAR(64) NOT NULL DEFAULT '',
    cloudflare_fronted TINYINT NOT NULL DEFAULT 0,
    server_header TEXT,
    cf_ray TEXT,
    probe_colo VARCHAR(64) NOT NULL DEFAULT '',
    asn INT NULL,
    asn_org VARCHAR(190) NOT NULL DEFAULT '',
    asn_cc CHAR(2) NOT NULL DEFAULT '',
    status VARCHAR(16) NOT NULL DEFAULT 'unknown',
    latency_ms INT NULL,
    speed_bps BIGINT NULL,
    checked_at BIGINT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (mirror_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
`);

// Idempotent migration for tables created by the previous (IP-based) schema:
// drop the obsolete ips/dns_at columns, add any missing new ones.
async function ensureMirrorColumns() {
  const [cols] = await conn.query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mirrorgate_monitor_mirrors'`,
  );
  const names = new Set(cols.map((c) => c.COLUMN_NAME));
  const add = [
    ["cloud", "VARCHAR(64) NOT NULL DEFAULT ''"],
    ["cloudflare_fronted", "TINYINT NOT NULL DEFAULT 0"],
    ["probe_colo", "VARCHAR(64) NOT NULL DEFAULT ''"],
    ["asn", "INT NULL"],
    ["asn_org", "VARCHAR(190) NOT NULL DEFAULT ''"],
    ["asn_cc", "CHAR(2) NOT NULL DEFAULT ''"],
  ];
  for (const [col, def] of add) {
    if (!names.has(col)) await conn.query(`ALTER TABLE mirrorgate_monitor_mirrors ADD COLUMN ${col} ${def}`);
  }
  for (const col of ["ips", "dns_at"]) {
    if (names.has(col)) await conn.query(`ALTER TABLE mirrorgate_monitor_mirrors DROP COLUMN ${col}`);
  }
}
await ensureMirrorColumns();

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
    (await resolve4(hostname)).forEach((ip) => out.add(ip));
  } catch (e) { /* no A */ }
  try {
    (await resolve6(hostname)).forEach((ip) => out.add(ip));
  } catch (e) { /* no AAAA */ }
  return [...out].slice(0, 8);
}

// IP -> ASN/org/country via ipwho.is (free, no key). Returns null on failure.
const asnCache = new Map();
async function asnLookup(ip) {
  if (!ip) return null;
  if (asnCache.has(ip)) return asnCache.get(ip);
  let r = null;
  try {
    const resp = await fetch("https://ipwho.is/" + encodeURIComponent(ip), {
      signal: AbortSignal.timeout(8000),
      headers: { "user-agent": "mirrorgate-monitor/1.0" },
    });
    const j = await resp.json();
    if (j && j.success && j.connection && j.connection.asn) {
      r = { asn: Number(j.connection.asn) || null, org: j.connection.org || "", cc: (j.country_code || "").toUpperCase().slice(0, 2) };
    }
  } catch (e) { /* ignore */ }
  asnCache.set(ip, r);
  return r;
}

const coloOf = (cfRay) => (cfRay ? cfRay.slice(cfRay.lastIndexOf("-") + 1) : "");

function isCloudflare(m) {
  const srv = (m.server || "").toLowerCase();
  const net = (m.network || "").toLowerCase();
  return net.includes("cloudflare") || srv.includes("cloudflare") || !!m.cfRay;
}

if (!dryRun) {
  const values = [];
  for (const m of mirrors) {
    // cloud = the mirror's deployment platform (catalog network when known,
    // else inferred from the serving edge). cloudflare_fronted records whether
    // the public endpoint is served via Cloudflare (all these mirrors are).
    const fronted = isCloudflare(m);
    const cloud = m.network || (fronted ? "cloudflare" : "");
    const probeColo = coloOf(m.cfRay);
    // Full IP is intentionally never stored. ASN (owning network) is tracked
    // only for mirrors whose origin is directly visible (NOT Cloudflare-fronted,
    // where the resolved IP is Cloudflare anycast and the ASN would be 13335).
    let asn = null, asnOrg = "", asnCc = "";
    if (!fronted) {
      const ips = await resolveIps(m.hostname);
      let info = null;
      for (const ip of ips) { info = await asnLookup(ip); if (info) break; }
      if (info) { asn = info.asn; asnOrg = info.org; asnCc = info.cc; }
    }
    values.push([
      m.id, m.name || "", m.host || "", m.hostname || "", m.homepage || "",
      m.style || "", JSON.stringify(m.kinds || []), m.priority || 50,
      m.network || "", m.region || "", m.deployment || "", m.note || "",
      cloud, fronted ? 1 : 0, m.server || null, m.cfRay || null, probeColo,
      asn, asnOrg, asnCc,
      m.status || "unknown", m.latencyMs || null, m.speedBps || null, m.checkedAt || null, now,
    ]);
  }
  if (values.length) {
    await conn.query(
      `INSERT INTO mirrorgate_monitor_mirrors
         (mirror_id, name, host, hostname, homepage, style, kinds, priority,
          network, region, deployment, note, cloud, cloudflare_fronted,
          server_header, cf_ray, probe_colo, asn, asn_org, asn_cc,
          status, latency_ms, speed_bps, checked_at, updated_at)
       VALUES ?
       ON DUPLICATE KEY UPDATE
         name = VALUES(name), host = VALUES(host), hostname = VALUES(hostname),
         homepage = VALUES(homepage), style = VALUES(style), kinds = VALUES(kinds),
         priority = VALUES(priority), network = VALUES(network), region = VALUES(region),
         deployment = VALUES(deployment), note = VALUES(note), cloud = VALUES(cloud),
         cloudflare_fronted = VALUES(cloudflare_fronted),
         server_header = VALUES(server_header), cf_ray = VALUES(cf_ray),
         probe_colo = VALUES(probe_colo), asn = VALUES(asn),
         asn_org = VALUES(asn_org), asn_cc = VALUES(asn_cc),
         status = VALUES(status), latency_ms = VALUES(latency_ms),
         speed_bps = VALUES(speed_bps), checked_at = VALUES(checked_at),
         updated_at = VALUES(updated_at)`,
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
// ---- Phase 4: JSON snapshots for the PHP read-offload host ----
// Stores the same JSON the monitor's read endpoints return (baseline,
// user-stats, ingest-stats, history, signed catalog) so a PHP/MySQL host can
// serve them without touching D1 or the monitor Worker. Also written to
// php/data/*.json for the zero-config file-based PHP deployment.
await conn.query(`
  CREATE TABLE IF NOT EXISTS mirrorgate_snapshots (
    name VARCHAR(64) NOT NULL PRIMARY KEY,
    body LONGTEXT NOT NULL,
    etag VARCHAR(80) NOT NULL DEFAULT '',
    updated_at BIGINT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
`);

const snapshots = [];
async function snapshot(name, path, validate) {
  try {
    const r = await fetch(api + path, {
      headers: { accept: "application/json", "user-agent": "mirrorgate-sync/1.0" },
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) { console.log("snapshot " + name + ": HTTP " + r.status + " (skipped)"); return; }
    const text = await r.text();
    let obj;
    try { obj = JSON.parse(text); } catch (e) { console.log("snapshot " + name + ": bad JSON (skipped)"); return; }
    if (validate && !validate(obj)) { console.log("snapshot " + name + ": validation failed (skipped)"); return; }
    snapshots.push({ name, text, etag: '"' + createHash("sha256").update(text).digest("hex") + '"' });
  } catch (e) {
    console.log("snapshot " + name + ": " + (e && e.message ? e.message : e));
  }
}
await snapshot("baseline", "/api/baseline", (o) => o && o.ok && Array.isArray(o.baseline));
await snapshot("user-stats", "/api/user-stats?days=2", (o) => o && o.ok && o.stats);
await snapshot("ingest-stats", "/api/ingest-stats?days=2", (o) => o && o.ok && o.stats);
await snapshot("history-72h", "/api/history?hours=72", (o) => o && o.ok && o.series);
await snapshot("catalog", "/api/catalog", (o) => o && o.meta && Array.isArray(o.mirrors) && o.signature);

if (!dryRun && snapshots.length) {
  const now2 = Date.now();
  for (const s of snapshots) {
    await conn.query(
      `INSERT INTO mirrorgate_snapshots (name, body, etag, updated_at) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE body = VALUES(body), etag = VALUES(etag), updated_at = VALUES(updated_at)`,
      [s.name, s.text, s.etag, now2],
    );
    console.log("snapshot " + s.name + ": " + s.text.length + " bytes etag " + s.etag.slice(0, 20) + "...");
  }
  const dataDir = fileURLToPath(new URL("../php/data/", import.meta.url));
  await mkdir(dataDir, { recursive: true });
  for (const s of snapshots) await writeFile(dataDir + s.name + ".json", s.text);
  await writeFile(dataDir + "etags.json", JSON.stringify(Object.fromEntries(snapshots.map((s) => [s.name, s.etag])), null, 2));
  console.log("wrote " + snapshots.length + " snapshot files to php/data/");
}

await conn.end();
console.log(dryRun ? "dry-run complete" : "synced mirrors + hourly, committed up to hour " + maxHour);
