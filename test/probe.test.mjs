import { test, after } from "node:test";
import assert from "node:assert/strict";
import { probeOne } from "../src/probe.js";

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
