/*
 * Server-side probe: measure latency (and optionally speed) of one mirror
 * against the fixed repository sample, then return a row-shaped object for D1.
 *
 * Runs inside the Cloudflare Worker, so it uses the global fetch and streams
 * bodies with a hard byte/time budget instead of buffering them.
 */
import { probeURLFor } from "./lib/mirror-url.mjs";

export const LATENCY_TIMEOUT_MS = 4500;
// Archive probes hit a large zip (cold mirrors may take seconds to fetch it
// upstream before sending headers); give them a longer first-byte budget so a
// slow archive route (e.g. chenc) is not mislabelled as timeout/failed.
export const ARCHIVE_TIMEOUT_MS = 8000;
export const SPEED_TIMEOUT_MS = 8000;
export const SPEED_BYTES = 256 * 1024; // 256 KiB sample
// Some mirrors sit behind a WAF (e.g. aaPanel on github.ednovas.xyz) that
// rejects non-browser User-Agents. Probe as a normal desktop browser so the
// monitor measures the mirror, not the WAF's bot rules.
export const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const UA = BROWSER_UA;
// Archive-kind sample (the same one Globalping measures). Raw and archive kinds
// are probed separately: many mirrors serve downloads/archives fine while their
// raw route is throttled or broken (and vice versa).
export const ARCHIVE_PROBE_URL = "https://github.com/git/git/archive/refs/tags/v2.43.0.zip";
// Repository-page sample for the web kind. Mirrors that proxy archives/raw fine
// may still 404 a repo page (e.g. gh.monlor.com), so web is measured separately
// and kept as a soft kind (never drags the download overall status down).
export const WEB_PROBE_URL = "https://github.com/cloudflare/workers-rs";
// Web/git/gist pages are a bonus capability: they are measured for per-kind
// routing but never drag the mirror's overall download status down.
export const SOFT_KINDS = new Set(["web"]);
export const DNS_DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";
const DNS_TIMEOUT_MS = 2000;

// IPv4 ranges Facebook has historically used for its DNS-poisoning sinkhole
// answers in mainland China. A mirror domain resolving into these is a hijack /
// pollution verdict, not a dead mirror.
const FACEBOOK_V4_RANGES = [
  ["31.13.24.0", 21], ["31.13.64.0", 18], ["31.13.96.0", 19],
  ["66.220.144.0", 20], ["69.63.176.0", 20], ["69.171.224.0", 19],
  ["74.119.76.0", 22], ["102.132.96.0", 20], ["103.4.96.0", 22],
  ["157.240.0.0", 16], ["173.252.64.0", 18], ["179.60.192.0", 22],
  ["185.60.216.0", 22], ["199.59.148.0", 22], ["204.15.20.0", 22],
];

export function ipv4ToInt(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || "").trim());
  if (!m) return null;
  const parts = m.slice(1, 5).map((s) => Number(s));
  if (parts.some((n) => n > 255)) return null;
  return ((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3];
}

export function isFacebookIp(ip) {
  const n = ipv4ToInt(ip);
  if (n == null) return false;
  for (const [base, bits] of FACEBOOK_V4_RANGES) {
    const b = ipv4ToInt(base);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if (((n & mask) >>> 0) === ((b & mask) >>> 0)) return true;
  }
  return false;
}

export function isBlockedErrorKind(kind) {
  return kind === "dns" || kind === "blocked";
}

export function blockedLabel(errorKind, detail) {
  if (errorKind === "dns") return "DNS 污染/被阻断" + (detail ? "（" + detail + "）" : "");
  if (errorKind === "blocked") return "DNS 污染/被阻断" + (detail ? "（" + detail + "）" : "（TLS/连接被阻断）");
  return "";
}

function hostFor(mirror, probeUrl) {
  try {
    if (mirror && mirror.host) return String(mirror.host).replace(/\.$/, "");
  } catch (e) { /* ignore */ }
  try {
    if (mirror && mirror.style === "host" && mirror.base) return new URL(mirror.base).hostname;
    if (probeUrl) return new URL(probeUrl).hostname;
    if (mirror && mirror.base) return new URL(mirror.base).hostname;
  } catch (e) { /* ignore */ }
  return "";
}

// Best-effort DNS diagnosis of a failed connection. Returns a verdict only when
// DoH gave a conclusive answer:
//   nxdomain  - the domain does not resolve (DNS pollution / NXDOMAIN hijack)
//   facebook  - resolves into Facebook's sinkhole ranges (classic DNS poisoning)
//   clean     - resolves to an ordinary address, so the failure is TLS/connection
//   null      - DoH unavailable / inconclusive
export async function diagnoseDns(mirror, probeUrl, fetchImpl = fetch) {
  const host = hostFor(mirror, probeUrl);
  if (!host || /^[\d.]+$/.test(host) || host.indexOf(".") < 0) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), DNS_TIMEOUT_MS);
  try {
    const url = DNS_DOH_ENDPOINT + "?name=" + encodeURIComponent(host) + "&type=A";
    const r = await fetchImpl(url, {
      headers: { accept: "application/dns-json", "user-agent": UA },
      signal: ctl.signal,
    });
    if (!r.ok) return null;
    const j = await r.json();
    const status = Number(j && j.Status);
    if (status === 3) {
      return { verdict: "nxdomain", host, errorKind: "dns", error: blockedLabel("dns", "域名 " + host + " NXDOMAIN") };
    }
    const answers = (j && Array.isArray(j.Answer) ? j.Answer : [])
      .filter((a) => a && (a.type === 1 || a.type === 5 || a.type === 28))
      .map((a) => String(a.data || ""));
    const fb = answers.find((ip) => isFacebookIp(ip));
    if (fb) {
      return { verdict: "facebook", host, errorKind: "dns", error: blockedLabel("dns", "域名解析到 Facebook IP " + fb) };
    }
    if (answers.length > 0) return { verdict: "clean", host };
    return null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function kindFailureRow(mirror, extra = {}) {
  return {
    id: mirror.id,
    reachable: false,
    ok: false,
    throttled: false,
    latencyMs: 0,
    speedBps: 0,
    status: 0,
    server: "",
    cfRay: "",
    cors: "unknown", // no HTTP response: browser CORS is not proven either way
    error: "",
    errorKind: "",
    kind: "",
    ...extra,
  };
}
// probe-latency.txt (the latency sample in the mirrorgate repo) contains this
// exact marker. A mirror that answers the probe URL with 200 but a different
// body is a "伪 200" — e.g. a degraded keep-alive endpoint that replies "ok"
// to every path (gh.acmsz.top) — and must not be reported as usable.
const PROBE_CONTENT_MARKER = "MirrorGate fixed latency probe sample";
const PROBE_SNIFF_BYTES = 512;

// Read up to maxBytes of a response body (then cancel the reader) so a
// keep-alive / block page can be sniffed without buffering a large asset.
async function readTextPrefix(res, maxBytes) {
  if (!res || !res.body || typeof res.body.getReader !== "function") return "";
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      total += value.length;
      if (total >= maxBytes) break;
    }
  } catch (e) { /* ignore read errors: treat as empty */ }
  try { await reader.cancel(); } catch (e) { /* ignore */ }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.length; }
  return new TextDecoder("utf-8", { fatal: false }).decode(buf);
}

function abortError() {
  const e = new Error("aborted");
  e.name = "AbortError";
  return e;
}

/**
 * Probe a single mirror.
 * @param {object} mirror mirror catalog entry
 * @param {Array<{url:string}>} candidates probe URL candidates (preferred first)
 * @param {{withSpeed?:boolean, timeoutMs?:number}} opts
 */
export async function probeOne(mirror, candidates, opts = {}) {
  const withSpeed = opts.withSpeed !== false;
  const kind = opts.kind || "";
  const chosen = probeURLFor(mirror, candidates);
  if (!chosen) {
    return kindFailureRow(mirror, {
      kind,
      error: "镜像不支持探针样本",
    });
  }

  // ---- latency: time until response headers arrive ----
  const latCtl = new AbortController();
  const latTimeout = opts.timeoutMs || (kind === "archive" ? ARCHIVE_TIMEOUT_MS : LATENCY_TIMEOUT_MS);
  const latTimer = setTimeout(() => latCtl.abort(), latTimeout);
  const t0 = Date.now();
  let res;
  try {
    res = await fetch(chosen.url, {
      method: "GET",
      redirect: "follow",
      signal: latCtl.signal,
      headers: { "User-Agent": UA, Accept: "*/*" },
    });
  } catch (e) {
    clearTimeout(latTimer);
    const aborted = e && e.name === "AbortError";
    // A latency timeout is neither a clean connection nor proven DNS/blocked
    // poisoning; don't spend a DoH subrequest on it, just mark the timeout.
    if (aborted) {
      return kindFailureRow(mirror, { kind, error: "测速请求超时", errorKind: "timeout" });
    }
    // Classify the failure before giving up: DNS NXDOMAIN / Facebook sinkhole
    // answers and TLS/connection resets are "DNS 污染/被阻断", not a generic
    // failed mirror.
    const diag = opts.allowDns === false ? null : await diagnoseDns(mirror, chosen.url, opts.fetchImpl || fetch);
    let errorKind = "";
    let error = "无法连接镜像";
    if (diag && diag.errorKind) {
      errorKind = diag.errorKind;
      error = diag.error;
    } else if (diag && diag.verdict === "clean") {
      errorKind = "blocked";
      error = blockedLabel("blocked", "TLS 连接被重置/无法连接");
    } else {
      errorKind = "connect";
    }
    return kindFailureRow(mirror, { kind, error, errorKind });
  }
  clearTimeout(latTimer);
  const latencyMs = Date.now() - t0;
  const throttled = res.status === 429 || res.status === 403;
  const rawOk = !throttled && res.status >= 200 && res.status < 400;
  // Edge/CDN hints: server header + Cloudflare cf-ray confirm which cloud fronts
  // the mirror, complementing the catalog `network` field.
  const serverHeader = res.headers.get("server") || "";
  const cfRay = res.headers.get("cf-ray") || "";
  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  // "形态嗅探" (OctoJet-style): a download/raw mirror that answers with an HTML
  // error page or a JSON limit/block body (WAF, 429/403 page, login wall) is not
  // serving the file at all, even on a 200 — it must not be reported usable.
  // The web kind legitimately returns HTML and the api kind returns JSON, so
  // only non-web / non-api kinds get the guard.
  const htmlIsFake = rawOk && !throttled && contentType.includes("text/html") && kind !== "web";
  const jsonIsFake = rawOk && !throttled && contentType.includes("application/json") && kind !== "api";
  // 伪 200 detection: a degraded keep-alive endpoint (e.g. gh.acmsz.top)
  // answers the probe URL with 200 + "ok" (text/plain), while a real mirror
  // forwarding probe-latency.txt returns the marker. Only verify textual
  // latency bodies; binary (zip/speed sample) and HTML responses skip the
  // check. A body that fails the marker is not usable, never speed-probed.
  let contentOk = true;
  let contentError = "";
  if (htmlIsFake || jsonIsFake) {
    contentOk = false;
    contentError = htmlIsFake
      ? "返回的是网页（HTML），非镜像内容"
      : "返回的是 JSON（限流/错误页），非镜像内容";
    if (res.body) await res.body.cancel().catch(() => {});
  } else if (rawOk && !throttled && contentType.includes("text/plain")) {
    const prefix = await readTextPrefix(res, PROBE_SNIFF_BYTES);
    if (!prefix.includes(PROBE_CONTENT_MARKER)) {
      contentOk = false;
      contentError = prefix.trim().length <= 16
        ? "镜像返回探活响应（非 GitHub 内容）"
        : "内容校验失败（响应不含固定样本标记）";
    }
  } else if (res.body) {
    await res.body.cancel().catch(() => {});
  }
  const okStatus = rawOk && contentOk;

  // ---- speed: re-request a Range slice and time the download ----
  let speedBps = 0;
  let speedError = "";
  if (withSpeed && okStatus && !throttled) {
    const spdCtl = new AbortController();
    const spdTimer = setTimeout(() => spdCtl.abort(), SPEED_TIMEOUT_MS);
    const s0 = Date.now();
    let sres = null;
    try {
      sres = await fetch(chosen.url, {
        method: "GET",
        redirect: "follow",
        signal: spdCtl.signal,
        headers: { "User-Agent": UA, Accept: "*/*", Range: `bytes=0-${SPEED_BYTES - 1}` },
      });
    } catch (e) {
      speedError = e && e.name === "AbortError" ? "速度采样超时" : "速度采样失败";
    }
    if (sres) {
      // Range-integrity gate (OctoJet-style): we asked for bytes 0..N-1. A 206
      // must carry a matching Content-Range starting at 0, and 416 means the
      // mirror could not serve the slice at all. A 200 with a Range request is
      // a mirror that ignores Range and streams the whole body — still usable
      // (we only read the first slice), so we do not reject it, just measure.
      let sOk = sres.status >= 200 && sres.status < 400;
      let rangeErr = "";
      if (sOk && sres.status === 206) {
        const cr = (sres.headers.get("content-range") || "").toLowerCase();
        if (!cr.startsWith("bytes 0-")) {
          sOk = false;
          rangeErr = "Content-Range 不匹配（" + (cr || "缺失") + "）";
        }
      } else if (sOk && sres.status === 416) {
        sOk = false;
        rangeErr = "Range 请求被拒绝（HTTP 416）";
      }
      if (sOk && sres.body) {
        try {
          const reader = sres.body.getReader();
          let bytes = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value ? value.byteLength : 0;
            if (bytes >= SPEED_BYTES) {
              await reader.cancel().catch(() => {});
              break;
            }
          }
          const elapsed = Date.now() - s0;
          if (bytes >= 1024 && elapsed > 0) {
            speedBps = Math.round((bytes * 1000) / elapsed);
          } else {
            speedError = bytes < 1024 ? "响应过小，无法测速" : "";
          }
        } catch (e) {
          speedError = e && e.name === "AbortError" ? "速度采样超时" : "读取响应失败";
        }
      } else {
        speedError = rangeErr || "速度请求被拒绝（HTTP " + sres.status + "）";
      }
    }
    clearTimeout(spdTimer);
  }

  // Drain / cancel the latency body so the connection is released promptly.
  if (res.body) await res.body.cancel().catch(() => {});

  let errorKind = "";
  if (throttled) errorKind = "throttled";
  else if (!contentOk) errorKind = "content";
  else if (!okStatus) errorKind = "http";
  // Browser CORS: without Access-Control-Allow-Origin the console's in-browser
  // probe cannot read the body even when the server answers. `*` is the safe
  // "any origin" case; a specific origin only works for that origin; absent
  // means the browser will block the read.
  const acao = res.headers.get("access-control-allow-origin") || "";
  const cors = acao === "*" ? "yes" : (acao ? "origin" : "no");
  return {
    id: mirror.id,
    kind,
    reachable: true,
    ok: okStatus,
    throttled,
    latencyMs: Math.max(0, Math.round(latencyMs)),
    speedBps,
    status: res.status,
    server: serverHeader,
    cfRay,
    cors,
    errorKind,
    error: throttled
      ? (res.status === 429 ? "HTTP 429（被限流）" : "HTTP 403（被拒绝）")
      : !contentOk
        ? contentError
        : okStatus
          ? (speedError || "")
          : "HTTP " + res.status,
  };
}

function kindLabel(k) {
  return k || "探针";
}

/**
 * Aggregate per-kind probe rows into the single row stored/returned for a
 * mirror. `ok` is true only when every probed kind is usable; raw and
 * release/archive outcomes are kept separately under `kindResults` so a
 * mirror that serves downloads but not raw reads as
 * "部分可用（raw 不可用）" instead of a blanket ok or failed.
 */
export function aggregateKindResults(perKind, opts = {}) {
  const soft = opts.softKinds || new Set();
  const kindResults = {};
  const rows = [];
  for (const key of Object.keys(perKind || {})) {
    const r = perKind[key];
    if (!r) continue;
    kindResults[key] = {
      kind: key,
      ok: !!r.ok,
      reachable: !!r.reachable,
      throttled: !!r.throttled,
      latencyMs: r.latencyMs || 0,
      speedBps: r.speedBps || 0,
      status: r.status || 0,
      error: r.error || "",
      errorKind: r.errorKind || "",
      server: r.server || "",
      cfRay: r.cfRay || "",
      cors: r.cors || "unknown",
    };
    rows.push(kindResults[key]);
  }
  if (!rows.length) {
    return {
      reachable: false, ok: false, throttled: false, latencyMs: 0, speedBps: 0,
      status: 0, server: "", cfRay: "", cors: "unknown", error: "镜像不支持探针样本", errorKind: "",
      kindResults: {},
    };
  }
  // Overall status reflects the primary download kinds only. Soft kinds (web
  // pages) are measured for per-kind routing but must not turn a mirror that
  // serves downloads fine into "degraded" just because it 404s repo pages.
  const poolRows = rows.filter((r) => !soft.has(r.kind));
  const effective = poolRows.length ? poolRows : rows;
  const okRows = effective.filter((r) => r.ok);
  const allOk = okRows.length === effective.length;
  const anyOk = okRows.length > 0;
  const allThrottled = effective.every((r) => r.throttled);
  const primary = kindResults.raw || kindResults.release || effective[0];
  const failedKinds = effective.filter((r) => !r.ok).map((r) => r.kind);
  const partial = anyOk && !allOk;
  let error = "";
  let errorKind = "";
  if (partial) {
    error = "部分可用（" + failedKinds.map(kindLabel).join("、") + " 不可用）";
    const firstBad = effective.find((r) => !r.ok);
    errorKind = (firstBad && firstBad.errorKind) || "partial";
  } else if (!allOk) {
    const withReason = effective.find((r) => r.error) || {};
    error = withReason.error || "不可用";
    errorKind = withReason.errorKind || "";
  }
  // Best browser-CORS signal across measured kinds (yes > origin > no > unknown).
  let cors = "unknown";
  for (const r of rows) {
    const c = r.cors || "unknown";
    if (c === "yes") { cors = "yes"; break; }
    if (c === "origin" && cors !== "yes") cors = "origin";
    else if (c === "no" && cors === "unknown") cors = "no";
  }
  return {
    reachable: rows.some((r) => r.reachable),
    ok: allOk,
    throttled: allThrottled,
    latencyMs: primary.latencyMs || 0,
    speedBps: primary.speedBps || 0,
    status: primary.status || 0,
    server: primary.server || "",
    cfRay: primary.cfRay || "",
    cors,
    error,
    errorKind,
    kindResults,
  };
}

/**
 * Probe every requested kind for one mirror (e.g. raw + archive) and return
 * the aggregate row (with per-kind `kindResults`). `kindCandidates` is an
 * array of { kind, candidates }. Kinds the mirror does not declare are skipped.
 */
export async function probeKinds(mirror, kindCandidates, opts = {}) {
  const kinds = (mirror && mirror.kinds) || [];
  const perKind = {};
  const softKinds = new Set();
  for (const kc of kindCandidates || []) {
    if (!kc || !kc.kind) continue;
    if (kinds.length && !kinds.includes(kc.kind)) continue;
    if (kc.soft) softKinds.add(kc.kind);
    const r = await probeOne(mirror, kc.candidates || [], {
      ...opts,
      kind: kc.kind,
      withSpeed: kc.kind === "raw" ? opts.withSpeed : false,
    });
    perKind[kc.kind] = r;
  }
  return { id: mirror.id, ...aggregateKindResults(perKind, { softKinds }) };
}
