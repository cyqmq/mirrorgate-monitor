/*
 * Server-side probe: measure latency (and optionally speed) of one mirror
 * against the fixed repository sample, then return a row-shaped object for D1.
 *
 * Runs inside the Cloudflare Worker, so it uses the global fetch and streams
 * bodies with a hard byte/time budget instead of buffering them.
 */
import { probeURLFor } from "./lib/mirror-url.mjs";

export const LATENCY_TIMEOUT_MS = 4500;
export const SPEED_TIMEOUT_MS = 8000;
export const SPEED_BYTES = 256 * 1024; // 256 KiB sample
const UA = "MirrorGate-Monitor/1.0 (probe)";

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
  const chosen = probeURLFor(mirror, candidates);
  if (!chosen) {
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
      error: "镜像不支持探针样本",
    };
  }

  // ---- latency: time until response headers arrive ----
  const latCtl = new AbortController();
  const latTimer = setTimeout(() => latCtl.abort(), LATENCY_TIMEOUT_MS);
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
      error: aborted ? "测速请求超时" : "无法连接镜像",
    };
  }
  clearTimeout(latTimer);
  const latencyMs = Date.now() - t0;
  const throttled = res.status === 429 || res.status === 403;
  const okStatus = !throttled && res.status >= 200 && res.status < 400;
  // Edge/CDN hints: server header + Cloudflare cf-ray confirm which cloud fronts
  // the mirror, complementing the catalog `network` field.
  const serverHeader = res.headers.get("server") || "";
  const cfRay = res.headers.get("cf-ray") || "";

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
      const sOk = sres.status >= 200 && sres.status < 400;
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
        speedError = "速度请求被拒绝（HTTP " + sres.status + "）";
      }
    }
    clearTimeout(spdTimer);
  }

  // Drain / cancel the latency body so the connection is released promptly.
  if (res.body) await res.body.cancel().catch(() => {});

  return {
    id: mirror.id,
    reachable: true,
    ok: okStatus,
    throttled,
    latencyMs: Math.max(0, Math.round(latencyMs)),
    speedBps,
    status: res.status,
    server: serverHeader,
    cfRay,
    error: throttled
      ? (res.status === 429 ? "HTTP 429（被限流）" : "HTTP 403（被拒绝）")
      : okStatus
        ? (speedError || "")
        : "HTTP " + res.status,
  };
}
