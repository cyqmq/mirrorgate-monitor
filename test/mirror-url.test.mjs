import { test } from "node:test";
import assert from "node:assert/strict";
import { parseProbeGithub, mirrorURL, probeURLFor } from "../src/lib/mirror-url.mjs";

const RAW = "https://raw.githubusercontent.com/cyqmq/mirrorgate/main/samples/probe-latency.txt";

test("parseProbeGithub: raw.githubusercontent.com sample -> raw info", () => {
  const info = parseProbeGithub(RAW);
  assert.ok(info);
  assert.equal(info.host, "raw.githubusercontent.com");
  assert.equal(info.kind, "raw");
  assert.equal(info.owner, "cyqmq");
  assert.equal(info.repo, "mirrorgate");
  assert.equal(info.ref, "main");
  assert.equal(info.path, "samples/probe-latency.txt");
  assert.equal(info.original, RAW);
});

test("parseProbeGithub: github.com archive -> archive info", () => {
  const info = parseProbeGithub("https://github.com/git/git/archive/refs/heads/main.zip");
  assert.ok(info);
  assert.equal(info.kind, "archive");
  assert.equal(info.owner, "git");
  assert.equal(info.repo, "git");
});

test("parseProbeGithub: rejects non-GitHub hosts", () => {
  assert.equal(parseProbeGithub("https://example.com/x"), null);
  assert.equal(parseProbeGithub("http://github.com/x"), null);
  assert.equal(parseProbeGithub(""), null);
});

test("mirrorURL: url style prefixes the original raw URL", () => {
  const m = { id: "u", style: "url", base: "https://gh-proxy.org/", kinds: ["raw"] };
  const url = mirrorURL(m, parseProbeGithub(RAW));
  assert.equal(url, "https://gh-proxy.org/https://raw.githubusercontent.com/cyqmq/mirrorgate/main/samples/probe-latency.txt");
});

test("mirrorURL: host style keeps the original host", () => {
  const m = { id: "h", style: "host", base: "https://github.cnxiaobai.com/", kinds: ["raw"] };
  const url = mirrorURL(m, parseProbeGithub(RAW));
  assert.equal(url, "https://github.cnxiaobai.com/raw.githubusercontent.com/cyqmq/mirrorgate/main/samples/probe-latency.txt");
});

test("mirrorURL: template style renders placeholders", () => {
  const m = { id: "t", style: "template", template: "https://raw.gitmirror.com/{owner}/{repo}/{ref}/{path}", kinds: ["raw"] };
  const url = mirrorURL(m, parseProbeGithub(RAW));
  assert.equal(url, "https://raw.gitmirror.com/cyqmq/mirrorgate/main/samples/probe-latency.txt");
});

test("mirrorURL: returns null when the mirror cannot serve the kind", () => {
  const m = { id: "x", style: "url", base: "https://x.example/", kinds: ["archive"] };
  assert.equal(mirrorURL(m, parseProbeGithub(RAW)), null);
});

test("probeURLFor: picks the first URL a mirror can serve (preferred then fallback)", () => {
  const archiveOnly = { id: "a", style: "url", base: "https://a.example/", kinds: ["archive"] };
  const cands = [
    { url: RAW },
    { url: "https://github.com/git/git/archive/refs/heads/main.zip" },
  ];
  const r = probeURLFor(archiveOnly, cands);
  assert.ok(r);
  assert.equal(r.kind, "archive");
  assert.ok(r.url.startsWith("https://a.example/https://github.com/git/git/archive/"));
});
