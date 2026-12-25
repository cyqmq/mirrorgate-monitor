/*
 * Sync the monitor catalog from MirrorGate's generated mirrors.json.
 *
 * Reads C:\Users\Administrator\mirrorgate\site\data\mirrors.json (the curated
 * catalog + Globalping baseline + probe URLs) and writes src/mirrors.json for
 * this Worker. Re-run after every MirrorGate baseline regeneration so the
 * monitor keeps probing the same catalog.
 *
 *   node scripts/sync-mirrors.mjs
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const SOURCE = join(ROOT, "..", "mirrorgate", "site", "data", "mirrors.json");
const TARGET = join(ROOT, "src", "mirrors.json");

const src = JSON.parse(readFileSync(SOURCE, "utf8"));
const metaRaw = JSON.parse(readFileSync(join(ROOT, "data", "mirrors-meta.json"), "utf8"));
const META = metaRaw.mirrors || {};
const mirrors = (src.mirrors || []).map((m) => ({
  id: m.id,
  name: m.name,
  host: m.host,
  homepage: m.homepage || "",
  style: m.style,
  base: m.base || "",
  template: m.template || "",
  kinds: m.kinds || [],
  priority: m.priority || 50,
  sources: m.sources || [],
  tags: m.tags || [],
  network: m.network || "",
  region: m.region || "",
  offlineSince: m.offlineSince || 0,
  meta: {
    deployment: (META[m.id] && META[m.id].deployment) || "",
    note: (META[m.id] && META[m.id].note) || "",
  },
  baseline: m.baseline
    ? {
        source: m.baseline.source || "globalping",
        checkedAt: m.baseline.checkedAt || null,
        status: m.baseline.status || "unknown",
        latencyMs: m.baseline.latencyMs || 0,
        speedBps: m.baseline.speedBps || 0,
        reliability: m.baseline.reliability ?? null,
        // Preserve the per-kind split and single/multi-vantage marker so the
        // monitor/status page never mistakes a single-point precheck for a
        // multi-vantage verified baseline (and shows partial raw/archive).
        ...(m.baseline.verification ? { verification: m.baseline.verification } : {}),
        ...(m.baseline.partial ? { partial: true } : {}),
        ...(m.baseline.error ? { error: m.baseline.error } : {}),
        ...(m.baseline.errorKind ? { errorKind: m.baseline.errorKind } : {}),
        ...(m.baseline.note ? { note: m.baseline.note } : {}),
        ...(m.baseline.kindResults ? { kindResults: m.baseline.kindResults } : {}),
      }
    : null,
}));

const probeUrls = {
  latency: src.probeUrls?.latency || "https://raw.githubusercontent.com/cyqmq/mirrorgate/main/samples/probe-latency.txt",
  speed: src.probeUrls?.speed || "https://raw.githubusercontent.com/cyqmq/mirrorgate/main/samples/probe-speed.bin",
  archive: src.probeUrls?.archive || "https://github.com/git/git/archive/refs/tags/v2.43.0.zip",
};

const out = {
  generatedAt: new Date().toISOString(),
  source: SOURCE,
  catalogVersion: src.catalogVersion || 0,
  mirrorCount: mirrors.length,
  probeUrls,
  mirrors,
};

mkdirSync(dirname(TARGET), { recursive: true });
writeFileSync(TARGET, JSON.stringify(out, null, 2) + "\n", "utf8");
console.log("synced", mirrors.length, "mirrors ->", TARGET);
