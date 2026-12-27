/*
 * Signed-catalog distribution endpoint (Phase 3): ms.<domain>/api/catalog.
 *
 * Stores the signed mirrors.catalog.json in a KV namespace (binding CATALOG)
 * per channel, with ETag / If-None-Match (304) negotiation. Publishing (PUT)
 * requires the monitor's EXPORT_TOKEN bearer secret. Mirrors the GitHub
 * Releases channel used by the Go engine; both serve the same signed format.
 */

const CHANNEL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function catalogKey(channel) {
  return "catalog:" + channel;
}

export async function handleCatalogRequest(request, env, url) {
  if (!env || !env.CATALOG || typeof env.CATALOG.getWithMetadata !== "function") {
    return json({ ok: false, error: "catalog store not configured" }, 503);
  }
  const rawChannel = (url.searchParams.get("channel") || env.CATALOG_CHANNEL || "stable").toLowerCase();
  if (!CHANNEL_RE.test(rawChannel)) return json({ ok: false, error: "invalid channel" }, 400);
  const key = catalogKey(rawChannel);
  const method = String(request.method || "GET").toUpperCase();

  if (method === "PUT" || method === "POST") {
    const auth = request.headers.get("Authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!env.EXPORT_TOKEN || token !== env.EXPORT_TOKEN) {
      return json({ ok: false, error: "unauthorized" }, 403);
    }
    let body;
    try { body = await request.text(); } catch (e) { return json({ ok: false, error: "invalid body" }, 400); }
    if (!body || body.length > MAX_CATALOG_BYTES) return json({ ok: false, error: "catalog size invalid" }, 400);
    let obj;
    try { obj = JSON.parse(body); } catch (e) { return json({ ok: false, error: "invalid json" }, 400); }
    if (!obj || typeof obj !== "object" || !obj.meta || !Array.isArray(obj.mirrors) || !obj.signature) {
      return json({ ok: false, error: "signed catalog (meta, mirrors, signature) required" }, 400);
    }
    const etag = '"' + (await sha256Hex(body)) + '"';
    await env.CATALOG.put(key, body, {
      metadata: { etag, version: Number(obj.meta.version) || 0, updatedAt: String(obj.meta.updatedAt || "") },
    });
    return json({ ok: true, channel: rawChannel, etag, version: Number(obj.meta.version) || 0, mirrors: obj.mirrors.length });
  }

  if (method === "GET" || method === "HEAD") {
    let entry = null;
    try {
      entry = await env.CATALOG.getWithMetadata(key, { type: "text" });
    } catch (e) {
      return json({ ok: false, error: "catalog store read failed" }, 502);
    }
    const value = entry && entry.value;
    if (!value) return json({ ok: false, error: "catalog not found" }, 404);
    const meta = entry && entry.metadata ? entry.metadata : {};
    const etag = meta.etag || ('"' + (await sha256Hex(value)) + '"');
    const inm = request.headers.get("If-None-Match") || "";
    if (inm && inm.split(",").map((s) => s.trim()).includes(etag)) {
      return new Response(null, { status: 304, headers: { etag, "cache-control": "public, max-age=60" } });
    }
    return new Response(method === "HEAD" ? null : value, {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        etag,
        "cache-control": "public, max-age=60",
        "x-catalog-version": String(meta.version || ""),
        "x-catalog-channel": rawChannel,
      },
    });
  }

  return json({ ok: false, error: "method not allowed" }, 405, { Allow: "GET, HEAD, PUT" });
}
