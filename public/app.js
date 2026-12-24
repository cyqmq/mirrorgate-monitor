/* MirrorGate monitor dashboard. Fetches /api/summary + /api/history. */
"use strict";

const $ = (id) => document.getElementById(id);
const fmtMs = (ms) => (ms > 0 ? (ms >= 1000 ? (ms / 1000).toFixed(2) + " s" : Math.round(ms) + " ms") : "—");
const fmtSpeed = (bps) => (bps > 0 ? (bps >= 1024 * 1024 ? (bps / 1024 / 1024).toFixed(2) + " MB/s" : (bps / 1024).toFixed(0) + " KB/s") : "—");
const fmtTime = (at) => (at ? new Date(at).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—");

let speedChart = null;
let latencyChart = null;
let mirrorOptions = [];

function pill(status) {
  if (!status) return '<span class="pill muted">未测</span>';
  if (status === "throttled") return '<span class="pill warn">限流</span>';
  if (status === "failed") return '<span class="pill bad">不可用</span>';
  return '<span class="pill ok">可用</span>';
}

function statusOf(p) {
  if (!p) return null;
  if (p.throttled) return "throttled";
  if (!p.reachable || !p.ok) return "failed";
  return "ok";
}

function renderCards(sum) {
  const c = sum.counts || {};
  const avail = c.ok + c.degraded;
  $("cards").innerHTML =
    card(c.total, "镜像总数") +
    card(avail, "当前可用") +
    card(c.throttled, "限流") +
    card(c.failed, "不可用") +
    card(c.unmeasured, "未实测");
}
function card(v, label) {
  return '<div class="card"><b>' + v + "</b><span>" + label + "</span></div>";
}

function renderRows(sum) {
  const tbody = $("rows");
  const rows = (sum.list || []).map((m) => {
    const p = m.probe;
    const st = statusOf(p);
    return (
      "<tr>" +
      "<td><strong>" + esc(m.name) + "</strong>" + (m.network ? " <small>" + esc(m.network) + "</small>" : "") + "</td>" +
      '<td>' + pill(st) + "</td>" +
      '<td class="num">' + fmtMs(p && p.latencyMs) + "</td>" +
      '<td class="num">' + fmtSpeed(p && p.speedBps) + "</td>" +
      '<td class="num muted">' + fmtMs(m.baseline && m.baseline.latencyMs) + " / " + fmtSpeed(m.baseline && m.baseline.speedBps) + "</td>" +
      '<td class="muted">' + fmtTime(p && p.at) + "</td>" +
      "</tr>"
    );
  }).join("");
  tbody.innerHTML = rows || "<tr><td colspan=6>暂无数据。</td></tr>";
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
