/* MirrorGate monitor dashboard. Fetches /api/summary + /api/history. */
"use strict";

const $ = (id) => document.getElementById(id);
const fmtMs = (ms) => (ms > 0 ? (ms >= 1000 ? (ms / 1000).toFixed(2) + " s" : Math.round(ms) + " ms") : "—");
const fmtSpeed = (bps) => (bps > 0 ? (bps >= 1024 * 1024 ? (bps / 1024 / 1024).toFixed(2) + " MB/s" : (bps / 1024).toFixed(0) + " KB/s") : "—");
const fmtTime = (at) => (at ? new Date(at).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—");

let speedChart = null;
let latencyChart = null;
let mirrorOptions = [];

const KIND_NAMES = { raw: "raw", archive: "archive", release: "release" };

function failingKinds(m) {
  const kr = m && m.kindResults;
  if (!kr) return [];
  return Object.keys(kr).filter((k) => kr[k] && !kr[k].ok);
}

function pill(status, m) {
  if (!status) return '<span class="pill muted">未测</span>';
  if (status === "partial") {
    const bad = failingKinds(m);
    return '<span class="pill warn">部分可用' + (bad.length ? "（" + esc(bad.map((k) => KIND_NAMES[k] || k).join("、")) + " 不可用）" : "") + "</span>";
  }
  if (status === "blocked") return '<span class="pill bad" title="' + esc((m && (m.error || "DNS 污染/解析被劫持/TLS 连接被阻断")) || "") + '">DNS 污染/被阻断</span>';
  if (status === "throttled") return '<span class="pill warn">限流</span>';
  if (status === "failed") return '<span class="pill bad">不可用</span>';
  // Single Cloudflare vantage: not the same evidence as the multi-vantage
  // Globalping baseline, so it is deliberately NOT painted as green "ok".
  return '<span class="pill warn" title="Cloudflare 单点预检通过；尚未经 Globalping 多视点验证">单点可用·待验证</span>';
}

function statusOf(m) {
  if (!m || !m.probe) return null;
  const kr = m.kindResults;
  if (kr && Object.keys(kr).length) {
    const rows = Object.keys(kr).map((k) => kr[k]).filter(Boolean);
    const ok = rows.filter((r) => r.ok);
    if (ok.length === rows.length) return "ok";
    if (ok.length > 0) return "partial";
    if (rows.every((r) => r.throttled)) return "throttled";
    if (rows.some((r) => r.errorKind === "dns" || r.errorKind === "blocked")) return "blocked";
    return "failed";
  }
  if (m.probe.throttled) return "throttled";
  if (!m.probe.reachable || !m.probe.ok) return (m.probe.errorKind === "dns" || m.probe.errorKind === "blocked") ? "blocked" : "failed";
  return "ok";
}

function kindCell(m) {
  const kr = m && m.kindResults;
  if (!kr || !Object.keys(kr).length) return '<span class="muted">未拆分</span>';
  return Object.keys(kr).map((k) => {
    const r = kr[k] || {};
    const cls = r.ok ? "ok" : (r.errorKind === "dns" || r.errorKind === "blocked") ? "bad" : "warn";
    const txt = r.ok ? "可用" : (r.errorKind === "dns" || r.errorKind === "blocked") ? "阻断" : (r.throttled ? "限流" : "不可用");
    return '<span class="pill ' + cls + '" title="' + esc((k + ": " + (r.ok ? "可用" : (r.error || "不可用")))) + '">' + esc(KIND_NAMES[k] || k) + " " + txt + "</span>";
  }).join(" ");
}

function renderCards(sum) {
  const c = sum.counts || {};
  const avail = c.ok + c.degraded;
  $("cards").innerHTML =
    card(c.total, "镜像总数") +
    card(c.ok || 0, "单点可用（待多视点验证）") +
    card(c.partial || 0, "部分可用（按 kind 拆分）") +
    card(c.blocked || 0, "DNS 污染/被阻断") +
    card(c.failed || 0, "不可用") +
    card(c.unmeasured, "未实测");
}
function card(v, label) {
  return '<div class="card"><b>' + v + "</b><span>" + label + "</span></div>";
}

function renderRows(sum) {
  const tbody = $("rows");
  const rows = (sum.list || []).map((m) => {
    const p = m.probe;
    const st = statusOf(m);
    return (
      "<tr>" +
      "<td><strong>" + esc(m.name) + "</strong>" + (m.network ? " <small>" + esc(m.network) + "</small>" : "") + "</td>" +
      "<td>" + pill(st, m) + "</td>" +
      '<td class="kind-cell">' + kindCell(m) + "</td>" +
      '<td class="num">' + fmtMs(p && p.latencyMs) + "</td>" +
      '<td class="num">' + fmtSpeed(p && p.speedBps) + "</td>" +
      '<td class="num muted">' + fmtMs(m.baseline && m.baseline.latencyMs) + " / " + fmtSpeed(m.baseline && m.baseline.speedBps) + "</td>" +
      '<td class="muted">' + fmtTime(p && p.at) + "</td>" +
      "</tr>"
    );
  }).join("");
  tbody.innerHTML = rows || "<tr><td colspan=7>暂无数据。</td></tr>";
  $("updated").textContent = "更新于 " + fmtTime(sum.generatedAt);
}

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

async function loadSummary() {
  const r = await fetch("/api/summary?hours=" + $("hours").value);
  const sum = await r.json();
  renderCards(sum);
  renderRows(sum);
  if (!mirrorOptions.length) {
    mirrorOptions = (sum.list || []).map((m) => m.name);
    const sel = $("mirror");
    for (const name of mirrorOptions) sel.add(new Option(name, name));
  }
  return sum;
}

async function loadHistory() {
  const hours = $("hours").value;
  const mirror = $("mirror").value;
  const r = await fetch("/api/history?hours=" + hours + (mirror ? "&mirror=" + encodeURIComponent(mirror) : ""));
  const data = await r.json();
  $("hours-label").textContent = hours;
  $("hours-label2").textContent = hours;
  renderSpeedChart(data, hours);
  renderLatencyChart(data, hours);
}

function renderSpeedChart(data, hours) {
  const series = data.series || {};
  const ids = Object.keys(series);
  const labels = ids.length ? series[ids[0]].map((p) => new Date(p.hour).toLocaleTimeString("zh-CN", { hour: "2-digit" })) : [];
  const datasets = ids.map((id) => ({
    label: id,
    data: series[id].map((p) => p.speed),
    borderWidth: 1.5,
    pointRadius: 0,
    tension: 0.25,
  }));
  if (speedChart) speedChart.destroy();
  speedChart = new Chart($("speedChart"), {
    type: "line",
    data: { labels, datasets },
    options: { animation: false, maintainAspectRatio: false, plugins: { legend: { display: false } },
      scales: { y: { title: { display: true, text: "MB/s" } } } },
  });
}

function renderLatencyChart(data, hours) {
  const series = data.series || {};
  const ids = Object.keys(series);
  const labels = ids.length ? series[ids[0]].map((p) => new Date(p.hour).toLocaleTimeString("zh-CN", { hour: "2-digit" })) : [];
  const datasets = ids.slice(0, 8).map((id) => ({
    label: id,
    data: series[id].map((p) => p.p50),
    borderWidth: 1.5,
    pointRadius: 0,
    tension: 0.25,
  }));
  if (latencyChart) latencyChart.destroy();
  latencyChart = new Chart($("latencyChart"), {
    type: "line",
    data: { labels, datasets },
    options: { animation: false, maintainAspectRatio: false, plugins: { legend: { position: "bottom" } },
      scales: { y: { title: { display: true, text: "ms" } } } },
  });
}

async function refresh() {
  try {
    await loadSummary();
    await loadHistory();
  } catch (e) {
    $("updated").textContent = "加载失败：" + e.message;
  }
}

$("hours").addEventListener("change", refresh);
$("mirror").addEventListener("change", loadHistory);
refresh();
setInterval(refresh, 5 * 60 * 1000);
