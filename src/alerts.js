/*
 * Mirror status-transition alerts (webhook) + global rate limiter via a
 * Durable Object. Pure helpers are unit-tested; the DO class only depends on
 * state.storage.get/put.
 */

export function diffStatuses(prev, curr) {
  const p = prev && typeof prev === "object" ? prev : {};
  const c = curr && typeof curr === "object" ? curr : {};
  const out = { newlyFailed: [], newlyThrottled: [], newlyRecovered: [] };
  for (const id of Object.keys(c)) {
    const before = p[id] || "unknown";
    const after = c[id];
    if ((after === "failed" || after === "throttled") && before !== after) {
      if (after === "failed") out.newlyFailed.push(id);
      else out.newlyThrottled.push(id);
    }
    if (after === "ok" && (before === "failed" || before === "throttled" || before === "degraded")) {
      out.newlyRecovered.push(id);
    }
  }
  return out;
}

export function statusOfResult(r) {
  if (!r) return "unknown";
  if (!r.reachable) return "failed";
  if (r.throttled) return "throttled";
  if (r.ok) return "ok";
  return "degraded";
}

export function buildAlertText(changes) {
  const lines = [];
  if (changes.newlyFailed.length) lines.push("新失败: " + changes.newlyFailed.join(", "));
  if (changes.newlyThrottled.length) lines.push("新限流: " + changes.newlyThrottled.join(", "));
  if (changes.newlyRecovered.length) lines.push("已恢复: " + changes.newlyRecovered.join(", "));
  return lines.join("\n");
}

/** Shape the webhook body for generic / dingtalk / feishu / wecom endpoints. */
export function alertWebhookBody(format, text) {
  if (format === "dingtalk" || format === "feishu" || format === "wecom") {
    return JSON.stringify({ msgtype: "text", text: { content: "MirrorGate 告警\n" + text } });
  }
  return JSON.stringify({ source: "mirrorgate-monitor", text: "MirrorGate 告警\n" + text, time: Date.now() });
}

export async function runAlertCheck(env, currentMap, fetchImpl) {
  const webhook = env && typeof env.ALERT_WEBHOOK === "string" ? env.ALERT_WEBHOOK.trim() : "";
  if (!webhook) return { sent: false, reason: "no-webhook" };
  const store = env.CATALOG;
  if (!store || typeof store.get !== "function") return { sent: false, reason: "no-state-store" };
  let prev = null;
  try { prev = await store.get("monitor:alert_state", "json"); } catch (e) { prev = null; }
  const changes = diffStatuses(prev || {}, currentMap || {});
  const changed = changes.newlyFailed.length + changes.newlyThrottled.length + changes.newlyRecovered.length;
  if (!changed) {
    try { await store.put("monitor:alert_state", JSON.stringify(currentMap || {})); } catch (e) { /* ignore */ }
    return { sent: false, changed: 0 };
  }
  const text = buildAlertText(changes);
  let sent = false;
  try {
    const f = fetchImpl || fetch;
    const res = await f(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: alertWebhookBody(String(env.ALERT_WEBHOOK_FORMAT || "").toLowerCase(), text),
      signal: AbortSignal.timeout(6000),
    });
    sent = !!res && res.ok;
  } catch (e) {
    sent = false;
  }
  try { await store.put("monitor:alert_state", JSON.stringify(currentMap || {})); } catch (e) { /* ignore */ }
  return { sent, changed, text };
}
