import { test, after } from "node:test";
import assert from "node:assert/strict";
import { probeOne, probeKinds, aggregateKindResults, isFacebookIp, BROWSER_UA, LATENCY_TIMEOUT_MS, ARCHIVE_TIMEOUT_MS } from "../src/probe.js";

const cands = [{ url: "https://raw.githubusercontent.com/cyqmq/mirrorgate/main/samples/probe-latency.txt" }];
const mirror = { id: "m1", style: "url", base: "https://mirror.example/", kinds: ["raw"] };

function res(status, body, headers = {}) {
  return new Response(body, {
    status,
    headers: { "content-type": "application/octet-stream", ...headers },
  });
}

test("probeOne: unreachable mirror reports reachable=false", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError("network down"); };
  try {
    const r = await probeOne(mirror, cands, { withSpeed: false });
    assert.equal(r.reachable, false);
    assert.equal(r.ok, false);
    assert.equal(r.error, "无法连接镜像");
  } finally {
    globalThis.fetch = orig;
  }
});

test("probeOne: 429 is throttled and never speed-probes", async () => {
  let calls = 0;
  const orig = globalThis.fetch;
  globalThis.fetch = async () => { calls += 1; return res(429, "rate limited"); };
  try {
    const r = await probeOne(mirror, cands, { withSpeed: true });
    assert.equal(calls, 1);
    assert.equal(r.throttled, true);
    assert.equal(r.ok, false);
    assert.equal(r.speedBps, 0);
    assert.ok(r.error.includes("429"));
  } finally {
    globalThis.fetch = orig;
  }
});

test("probeOne: ok latency + 256 KiB range speed sample", async () => {
  const orig = globalThis.fetch;
  const body = new Uint8Array(256 * 1024).fill(0x61);
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return res(calls === 1 ? 200 : 206, calls === 1 ? "ok" : body, {
      "content-range": "bytes 0-262143/262144",
      "accept-ranges": "bytes",
    });
  };
  try {
    const r = await probeOne(mirror, cands, { withSpeed: true });
    assert.equal(calls, 2);
    assert.equal(r.reachable, true);
    assert.equal(r.ok, true);
    assert.ok(r.latencyMs >= 0);
    assert.ok(r.speedBps > 0);
  } finally {
    globalThis.fetch = orig;
  }
});

test("probeOne: tiny speed body is reported as unmeasurable", async () => {
  const orig = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return res(calls === 1 ? 200 : 206, calls === 1 ? "ok" : "tiny", {
      "content-range": "bytes 0-3/4",
      "accept-ranges": "bytes",
    });
  };
  try {
    const r = await probeOne(mirror, cands, { withSpeed: true });
    assert.equal(r.speedBps, 0);
    assert.ok(r.error.includes("过小"));
  } finally {
    globalThis.fetch = orig;
  }
});

test("probeOne: unsupported mirror returns error without fetching", async () => {
  let calls = 0;
  const orig = globalThis.fetch;
  globalThis.fetch = async () => { calls += 1; return res(200, "ok"); };
  try {
    const noKind = { id: "m2", style: "url", base: "https://x.example/", kinds: ["archive"] };
    const r = await probeOne(noKind, cands, { withSpeed: false });
    assert.equal(calls, 0);
    assert.equal(r.reachable, false);
    assert.ok(r.error.includes("不支持"));
  } finally {
    globalThis.fetch = orig;
  }
});

test("probeOne: a 200 'ok' keep-alive reply (text/plain) is not usable", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async () => new Response("ok", { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
  try {
    const r = await probeOne(mirror, cands, { withSpeed: false });
    assert.equal(r.reachable, true);
    assert.equal(r.ok, false, "a keep-alive 'ok' body must fail content verification");
    assert.match(r.error, /探活响应/);
  } finally {
    globalThis.fetch = orig;
  }
});

test("probeOne: a text/plain body carrying the probe marker is usable", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async () => new Response("MirrorGate fixed latency probe sample\nhttps://github.com/cyqmq/mirrorgate\n", { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
  try {
    const r = await probeOne(mirror, cands, { withSpeed: false });
    assert.equal(r.reachable, true);
    assert.equal(r.ok, true, "the real probe sample must pass content verification");
    assert.equal(r.error, "");
  } finally {
    globalThis.fetch = orig;
  }
});

test("probeOne: uses a desktop browser User-Agent (WAFs like aaPanel reject bot UAs)", async () => {
  const orig = globalThis.fetch;
  let ua = "";
  globalThis.fetch = async (_url, init) => {
    ua = (init && init.headers && init.headers["User-Agent"]) || "";
    return new Response("MirrorGate fixed latency probe sample", { status: 200, headers: { "content-type": "text/plain" } });
  };
  try {
    await probeOne(mirror, cands, { withSpeed: false });
    assert.equal(ua, BROWSER_UA);
    assert.match(ua, /Mozilla\/5\.0 .*Chrome\//);
  } finally {
    globalThis.fetch = orig;
  }
});

test("probeKinds: raw throttled + archive ok is partial (raw unavailable)", async () => {
  const orig = globalThis.fetch;
  const multi = { id: "m3", host: "multi.example", style: "url", base: "https://multi.example/", kinds: ["raw", "archive"] };
  globalThis.fetch = async (url) => {
    if (String(url).includes("probe-latency")) return res(429, "rate limited", { "content-type": "text/plain" });
    return res(200, new Uint8Array([0x50, 0x4b, 3, 4]), { "content-type": "application/zip" });
  };
  try {
    const r = await probeKinds(multi, [
      { kind: "raw", candidates: cands },
      { kind: "archive", candidates: [{ url: "https://github.com/git/git/archive/refs/tags/v2.43.0.zip" }] },
    ], { withSpeed: false });
    assert.equal(r.ok, false);
    assert.equal(r.reachable, true);
    assert.equal(r.kindResults.raw.ok, false);
    assert.equal(r.kindResults.raw.throttled, true);
    assert.equal(r.kindResults.archive.ok, true);
    assert.match(r.error, /部分可用（raw 不可用）/);
  } finally {
    globalThis.fetch = orig;
  }
});

test("probeKinds: archive kind uses the longer archive timeout budget", () => {
  assert.ok(ARCHIVE_TIMEOUT_MS > LATENCY_TIMEOUT_MS);
});

test("aggregateKindResults: both kinds ok is the only full ok", () => {
  const r = aggregateKindResults({
    raw: { ok: true, reachable: true, latencyMs: 20, status: 200 },
    archive: { ok: true, reachable: true, latencyMs: 40, status: 200 },
  });
  assert.equal(r.ok, true);
  assert.equal(r.error, "");
  assert.equal(r.latencyMs, 20);
});

test("aggregateKindResults: best CORS signal is propagated (yes > origin > no)", () => {
  const r = aggregateKindResults({
    raw: { ok: true, reachable: true, latencyMs: 20, status: 200, cors: "no" },
    archive: { ok: true, reachable: true, latencyMs: 40, status: 200, cors: "yes" },
    web: { ok: true, reachable: true, latencyMs: 30, status: 200, cors: "origin" },
  });
  assert.equal(r.cors, "yes");
  assert.equal(r.kindResults.raw.cors, "no");
  assert.equal(r.kindResults.web.cors, "origin");
});

test("aggregateKindResults: a soft web failure never degrades the download status", () => {
  const r = aggregateKindResults({
    raw: { ok: true, reachable: true, latencyMs: 20, status: 200, cors: "yes" },
    archive: { ok: true, reachable: true, latencyMs: 40, status: 200, cors: "yes" },
    web: { ok: false, reachable: true, latencyMs: 0, status: 404, cors: "yes" },
  }, { softKinds: new Set(["web"]) });
  // Downloads (raw+archive) are fine: overall stays ok, not degraded by web 404.
  assert.equal(r.ok, true);
  assert.equal(r.error, "");
  assert.equal(r.kindResults.web.ok, false);
  assert.equal(r.kindResults.web.status, 404);
});

test("probeOne: records browser CORS from the Access-Control-Allow-Origin header", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async () => res(200, "ok", {
    "content-type": "text/plain",
    "access-control-allow-origin": "*",
  });
  try {
    const r = await probeOne(mirror, cands, { withSpeed: false });
    assert.equal(r.cors, "yes");
  } finally {
    globalThis.fetch = orig;
  }
});

test("probeOne: absent Access-Control-Allow-Origin means no browser CORS", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async () => res(200, "ok", { "content-type": "text/plain" });
  try {
    const r = await probeOne(mirror, cands, { withSpeed: false });
    assert.equal(r.cors, "no");
  } finally {
    globalThis.fetch = orig;
  }
});

test("probeOne: latency timeout is labelled timeout without spending DoH", async () => {
  const orig = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    const e = new Error("aborted");
    e.name = "AbortError";
    throw e;
  };
  try {
    const r = await probeOne({ ...mirror, host: "slow.example" }, cands, { withSpeed: false });
    assert.equal(r.ok, false);
    assert.equal(r.errorKind, "timeout");
    assert.match(r.error, /超时/);
    assert.equal(calls, 1, "timeout must not issue a DoH request");
  } finally {
    globalThis.fetch = orig;
  }
});

test("DNS/blocked classification helpers", () => {
  assert.equal(isFacebookIp("31.13.64.35"), true);
  assert.equal(isFacebookIp("157.240.1.35"), true);
  assert.equal(isFacebookIp("140.82.112.3"), false);
  assert.equal(isFacebookIp("not-an-ip"), false);
});

test("probeOne: NXDOMAIN via DoH is labelled DNS 污染/被阻断, not generic failed", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("dns-query")) {
      return new Response(JSON.stringify({ Status: 3, Answer: [] }), { status: 200, headers: { "content-type": "application/dns-json" } });
    }
    throw new TypeError("network down");
  };
  try {
    const r = await probeOne({ ...mirror, host: "poison.example" }, cands, { withSpeed: false });
    assert.equal(r.ok, false);
    assert.equal(r.errorKind, "dns");
    assert.match(r.error, /DNS 污染\/被阻断/);
    assert.match(r.error, /NXDOMAIN/);
  } finally {
    globalThis.fetch = orig;
  }
});

test("probeOne: resolving to a Facebook IP via DoH is labelled DNS 污染/被阻断", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("dns-query")) {
      return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "31.13.64.35" }] }), { status: 200, headers: { "content-type": "application/dns-json" } });
    }
    throw new TypeError("network down");
  };
  try {
    const r = await probeOne({ ...mirror, host: "fb.example" }, cands, { withSpeed: false });
    assert.equal(r.errorKind, "dns");
    assert.match(r.error, /Facebook IP/);
  } finally {
    globalThis.fetch = orig;
  }
});

test("probeOne: clean DNS + TLS/connection failure is blocked, not dns", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes("dns-query")) {
      return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: "140.82.112.3" }] }), { status: 200, headers: { "content-type": "application/dns-json" } });
    }
    throw new TypeError("TLS reset");
  };
  try {
    const r = await probeOne({ ...mirror, host: "reset.example" }, cands, { withSpeed: false });
    assert.equal(r.errorKind, "blocked");
    assert.match(r.error, /DNS 污染\/被阻断/);
  } finally {
    globalThis.fetch = orig;
  }
});
