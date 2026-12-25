/*
 * Pull the monitor's live baseline from /api/baseline and write it in a shape
 * that mirrorgate's sitegen can merge into its mirrors.json baseline.
 *
 *   node scripts/pull-baseline.mjs [--out <path>] [--api <url>]
 *
 * Default out: ../mirrorgate/site/data/baseline.monitor.json (mirrorgate repo).
 * Output is a map keyed by mirror id:
 *   { "<id>": { source:"monitor", checkedAt, status, latencyMs, speedBps, reliability } }
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const arg = (name, def) => {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
};

const api = arg("--api", process.env.MONITOR_API || "https://ms.clc.ccwu.cc");
const out = resolve(arg("--out", join(ROOT, "..", "mirrorgate", "site", "data", "baseline.monitor.json")));
const dryRun = process.argv.includes("--dry-run");

const r = await fetch(api + "/api/baseline");
const data = await r.json();
if (!data.ok) throw new Error("baseline fetch failed: " + JSON.stringify(data));

const map = {};
for (const m of data.baseline || []) {
  const e = {
    source: "monitor",
    checkedAt: m.checkedAt || null,
    status: m.status,
    latencyMs: m.latencyMs || 0,
    speedBps: m.speedBps || 0,
    reliability: m.reliability || 0,
  };
  if (m.partial) e.partial = true;
  if (m.error) e.error = m.error;
  if (m.errorKind) e.errorKind = m.errorKind;
  if (m.note) e.note = m.note;
  if (m.kindResults) e.kindResults = m.kindResults;
  map[m.id] = e;
}

if (dryRun) {
  console.log(JSON.stringify(map, null, 2));
} else {
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(map, null, 2) + "\n", "utf8");
  console.log("wrote", Object.keys(map).length, "baseline entries ->", out);
}
