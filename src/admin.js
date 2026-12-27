/*
 * Lightweight admin panel for the monitor station (/__admin).
 *
 * Auth: the panel asks for the monitor's EXPORT_TOKEN (or ADMIN_TOKEN) and sends
 * it as `x-admin-token` / `Authorization: Bearer` on every API call. The page
 * itself is static; all data endpoints require the token.
 *
 * Endpoints used:
 *   GET  /__api/admin/overview   (this module)
 *   POST /__probe?speed=1        (existing, x-monitor-token)
 *   PUT  /api/catalog            (existing, Authorization: Bearer)
 */
import { latestPerMirror, getWatermark } from "./db.js";

export function adminAuthed(request, env) {
  const expected = (env && (env.ADMIN_TOKEN || env.EXPORT_TOKEN)) || "";
  if (!expected) return false;
  const h = request.headers || {};
  const direct = h.get ? (h.get("x-admin-token") || "") : "";
  const auth = h.get ? (h.get("authorization") || "") : "";
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  return direct === expected || bearer === expected;
}

export async function adminOverview(env, mirrors, probeView) {
  const now = Date.now();
  const out = { ok: true, now, mirrors: (mirrors || []).length, statusCounts: {}, catalog: null, alertState: null, watermark: 0 };
  try {
    const rows = await latestPerMirror(env.DB, now - 24 * 3600 * 1000);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    for (const m of mirrors || []) {
      const v = probeView(byId[m.id]);
      const st = (v && v.status) || "unknown";
      out.statusCounts[st] = (out.statusCounts[st] || 0) + 1;
    }
  } catch (e) {
    out.dbError = String((e && e.message) || e);
  }
  try {
    out.watermark = await getWatermark(env.DB);
  } catch (e) { /* ignore */ }
  try {
    if (env.CATALOG && typeof env.CATALOG.getWithMetadata === "function") {
      const channel = (env.CATALOG_CHANNEL || "stable").toLowerCase();
      const entry = await env.CATALOG.getWithMetadata("catalog:" + channel, { type: "text" });
      if (entry && entry.value) {
        const meta = entry.metadata || {};
        out.catalog = {
          channel,
          present: true,
          size: entry.value.length,
          etag: meta.etag || "",
          version: meta.version || 0,
          updatedAt: meta.updatedAt || "",
        };
      } else {
        out.catalog = { channel, present: false };
      }
      const alert = await env.CATALOG.get("monitor:alert_state", "json");
      out.alertState = alert || null;
    }
  } catch (e) {
    out.catalog = { error: String((e && e.message) || e) };
  }
  return out;
}

export function adminHtml() {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>MirrorGate Monitor Admin</title>
<style>
body{margin:0;font:14px/1.6 system-ui,"Microsoft YaHei",sans-serif;background:#0f172a;color:#e2e8f0}
.wrap{max-width:920px;margin:0 auto;padding:20px}
h1{font-size:20px;margin:0 0 14px}
.card{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:14px 16px;margin:12px 0}
label{display:block;font-size:12px;color:#94a3b8;margin-bottom:4px}
input[type=password],textarea{width:100%;box-sizing:border-box;background:#0f172a;color:#e2e8f0;border:1px solid #475569;border-radius:8px;padding:8px 10px;font:inherit}
button{background:#2563eb;color:#fff;border:0;border-radius:8px;padding:8px 14px;margin:4px 8px 4px 0;cursor:pointer;font:inherit}
button.sec{background:#334155}
pre{background:#0b1220;border-radius:8px;padding:12px;overflow:auto;max-height:420px;font-size:12px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.muted{color:#94a3b8;font-size:12px}
</style></head><body><div class="wrap">
<h1>MirrorGate Monitor Admin</h1>
<div class="card">
  <label for="tok">管理令牌（监测站 EXPORT_TOKEN / ADMIN_TOKEN，仅保存在本浏览器 localStorage）</label>
  <div class="row"><input id="tok" type="password" placeholder="EXPORT_TOKEN" style="flex:1"><button onclick="saveTok()">保存</button><button class="sec" onclick="clearTok()">清除</button></div>
</div>
<div class="card">
  <div class="row">
    <button onclick="overview()">刷新概览</button>
    <button class="sec" onclick="probe(0)">触发延迟探测</button>
    <button class="sec" onclick="probe(1)">触发测速探测</button>
  </div>
  <div class="muted" id="msg"></div>
</div>
<div class="card">
  <label>发布签名镜像目录（上传 mirrors.catalog.json → PUT /api/catalog?channel=stable）</label>
  <div class="row"><input id="catfile" type="file" accept=".json,application/json"><button onclick="publishCatalog()">发布目录</button></div>
</div>
<div class="card"><label>输出</label><pre id="out">(尚未请求)</pre></div>
<script>
var TKEY="mirrorgate.adminToken";
function tok(){return localStorage.getItem(TKEY)||"";}
function saveTok(){localStorage.setItem(TKEY,document.getElementById("tok").value.trim());msg("令牌已保存");}
function clearTok(){localStorage.removeItem(TKEY);document.getElementById("tok").value="";msg("令牌已清除");}
function msg(s){document.getElementById("msg").textContent=s;}
function show(o){document.getElementById("out").textContent=typeof o==="string"?o:JSON.stringify(o,null,2);}
function H(extra){var t=tok();var h={"x-admin-token":t,"Authorization":"Bearer "+t};for(var k in (extra||{}))h[k]=extra[k];return h;}
window.onload=function(){document.getElementById("tok").value=tok();};
async function overview(){
  msg("加载中...");
  try{var r=await fetch("/__api/admin/overview",{headers:H()});var j=await r.json();show(j);msg(r.ok?"概览已更新":"错误 "+r.status);}catch(e){show(String(e));msg("失败");}
}
async function probe(speed){
  if(!confirm("确认在服务端立即触发一轮探测？"))return;
  msg("探测中...");
  try{var r=await fetch("/__probe?speed="+(speed?1:0),{method:"POST",headers:{"x-monitor-token":tok()}});var j=await r.json();show(j);msg(r.ok?"探测完成":"错误 "+r.status);}catch(e){show(String(e));msg("失败");}
}
async function publishCatalog(){
  var f=document.getElementById("catfile").files[0];
  if(!f){msg("请选择 mirrors.catalog.json");return;}
  var text=await f.text();
  msg("发布中...");
  try{var r=await fetch("/api/catalog?channel=stable",{method:"PUT",headers:{"Content-Type":"application/json","Authorization":"Bearer "+tok()},body:text});var j=await r.json();show(j);msg(r.ok?"目录已发布":"错误 "+r.status);}catch(e){show(String(e));msg("失败");}
}
</script></div></body></html>`;
}
