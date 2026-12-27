/*
 * Durable Object global rate limiter.
 *
 * The monitor's in-memory rate maps are per-isolate; a Durable Object gives a
 * single consistent counter across all isolates. The Worker calls it through
 * doRateOk(); when the binding is missing (local dev / old deployments) callers
 * fall back to the in-memory limiter.
 */
export class RateLimiter {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    let body;
    try { body = await request.json(); } catch (e) { return json({ ok: false, error: "bad json" }, 400); }
    const key = String(body.key || "");
    const limit = Math.max(1, Math.min(100000, Number(body.limit) || 60));
    const windowMs = Math.max(1000, Number(body.windowMs) || 3600 * 1000);
    if (!key) return json({ ok: false, error: "key required" }, 400);
    const storage = this.state.storage;
    const k = "rl:" + key;
    const now = Date.now();
    let rec = await storage.get(k);
    if (!rec || typeof rec.t !== "number" || now - rec.t > windowMs) rec = { t: now, n: 0 };
    if (rec.n >= limit) return json({ ok: false, retryAfterMs: Math.max(0, rec.t + windowMs - now) }, 429);
    rec.n += 1;
    await storage.put(k, rec);
    return json({ ok: true, n: rec.n });
  }
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
}

/** Ask the DO limiter; returns true/false or null when the binding is unavailable. */
export async function doRateOk(env, kind, ip, limit, windowMs) {
  if (!env || !env.RATE_LIMITER || !ip) return null;
  try {
    const id = env.RATE_LIMITER.idFromName(kind);
    const stub = env.RATE_LIMITER.get(id);
    const res = await stub.fetch("https://rate-limiter/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: ip, limit, windowMs }),
    });
    return !!res.ok;
  } catch (e) {
    return null;
  }
}
