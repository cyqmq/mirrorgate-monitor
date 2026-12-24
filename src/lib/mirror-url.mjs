/*
 * Self-contained mirror URL construction for the monitor station.
 * Extracted from MirrorGate's core.js (pure functions, no DOM / window).
 *
 * The monitor only ever probes the fixed repository samples, so the parser is
 * deliberately narrow: it recognises github.com (release/archive/raw/web/git)
 * and raw.githubusercontent.com / codeload.github.com hosts, and rejects
 * everything else. This keeps the Worker tiny and avoids carrying the full
 * console input parser.
 */

const GITHUB_HOSTS = {
  "github.com": "github.com",
  "www.github.com": "github.com",
  "raw.githubusercontent.com": "raw.githubusercontent.com",
  "codeload.github.com": "codeload.github.com",
  "gist.github.com": "gist.github.com",
  "gist.githubusercontent.com": "gist.githubusercontent.com",
  "api.github.com": "api.github.com",
  "objects.githubusercontent.com": "objects.githubusercontent.com",
  "release-assets.githubusercontent.com": "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com": "github-releases.githubusercontent.com",
};

const TEMPLATE_RE = /\{([^{}]*)\}/g;
const KNOWN_PLACEHOLDERS = new Set([
  "url", "owner", "repo", "ref", "path", "tag", "file", "query", "scheme", "host",
]);
const RAW_FIELDS = new Set(["owner", "repo", "ref", "tag", "file"]);

export function goPathEscape(seg) {
  return encodeURIComponent(String(seg))
    .replace(/%(24|26|2B|3A|3D|40)/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/[!'()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase());
}

function escapeJoin(segs) {
  return segs.map(goPathEscape).join("/");
}

function stripTrailingSlashes(p) {
  return String(p || "").replace(/\/+$/, "");
}

function ensureTrailingSlash(s) {
  return s && !s.endsWith("/") ? s + "/" : s;
}

function appendFragment(url, fragment) {
  return fragment ? url + "#" + fragment : url;
}

function validateBuiltURL(out) {
  try {
    const u = new URL(out);
    if (!u.host || u.protocol !== "https:" || u.username || u.password) return null;
    return out;
  } catch (e) {
    return null;
  }
}

function classifyGitHubCom(info, segs) {
  info.kind = "web";
  if (segs.length === 0) return;
  info.owner = segs[0];
  if (segs.length >= 2) {
    const repoRaw = segs[1];
    const dotGit = repoRaw.endsWith(".git");
    info.repo = dotGit ? repoRaw.slice(0, -4) : repoRaw;
    if (dotGit) {
      info.kind = "git";
      return;
    }
  }
  if (segs.length < 3) return;
  const third = segs[2];

  if (third === "info" && segs.length >= 4 && segs[3] === "refs") {
    info.kind = "git";
    return;
  }
  if (third === "git-upload-pack" || third === "git-receive-pack") {
    info.kind = "git";
    return;
  }

  if (third === "releases") {
    if (segs.length >= 5 && segs[3] === "download") {
      info.kind = "release";
      info.tag = segs.slice(4, segs.length - 1).join("/");
      info.file = segs[segs.length - 1];
      info.path = escapeJoin(segs.slice(4));
      return;
    }
    if (segs.length >= 6 && segs[3] === "latest" && segs[4] === "download") {
      info.kind = "release";
      info.tag = "latest";
      info.file = segs[segs.length - 1];
      info.path = escapeJoin(segs.slice(5));
      return;
    }
  } else if (third === "archive") {
    info.kind = "archive";
    info.path = escapeJoin(segs.slice(3));
    return;
  } else if (third === "tarball" || third === "zipball") {
    info.kind = "archive";
    if (segs.length >= 4) {
      info.ref = segs[3];
      info.path = escapeJoin(segs.slice(4));
    }
    return;
  } else if (third === "raw") {
    if (segs.length >= 5) {
      info.kind = "raw";
      info.ref = segs[3];
      info.path = escapeJoin(segs.slice(4));
      return;
    }
  }
}

function classifyRawHost(info, segs) {
  info.kind = "web";
  if (segs.length === 0) return;
  info.owner = segs[0];
  if (segs.length >= 2) info.repo = segs[1];
  if (segs.length >= 3) {
    info.kind = "raw";
    info.ref = segs[2];
    info.path = escapeJoin(segs.slice(3));
  }
}

/**
 * Parse a fixed probe URL (a github.com or raw.githubusercontent.com link) into
 * the info shape mirrorURL() expects. Returns null when the URL is not a
 * GitHub probe link.
 */
export function parseProbeGithub(raw) {
  const s = String(raw == null ? "" : raw).trim();
  if (!s) return null;
  let u;
  try {
    u = new URL(s);
  } catch (e) {
    return null;
  }
  if (u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  const canonical = GITHUB_HOSTS[host];
  if (!canonical) return null;
  if (u.username || u.password) return null;

  const pathNoSlash = stripTrailingSlashes(u.pathname);
  let decodedSegs;
  try {
    decodedSegs = pathNoSlash.split("/").filter(Boolean).map((seg) => decodeURIComponent(seg));
  } catch (e) {
    return null;
  }
  if (decodedSegs.some((seg) => seg === "." || seg === "..")) return null;

  const canonicalPath = pathNoSlash ? "/" + decodedSegs.map(goPathEscape).join("/") : "";
  const origPath = stripTrailingSlashes(u.pathname);
  const fragment = u.hash ? u.hash.slice(1) : "";
  const query = u.search ? u.search.slice(1) : "";
  const original = "https://" + canonical + origPath + (query ? "?" + query : "");

  const info = {
    kind: "other",
    host: canonical,
    github: true,
    directOnly: false,
    original,
    full: fragment ? original + "#" + fragment : original,
    fragment,
    query,
    escapedPath: canonicalPath,
    pathname: canonicalPath,
    owner: "", repo: "", ref: "", path: "", tag: "", file: "",
  };

  if (canonical === "github.com") classifyGitHubCom(info, decodedSegs);
  else if (canonical === "raw.githubusercontent.com") classifyRawHost(info, decodedSegs);
  else if (canonical === "codeload.github.com") {
    info.kind = "codeload";
    if (decodedSegs.length >= 1) info.owner = decodedSegs[0];
    if (decodedSegs.length >= 2) info.repo = decodedSegs[1];
    if (decodedSegs.length >= 3) info.ref = decodedSegs[2];
  }
  return info;
}

function renderTemplate(tpl, info) {
  if (!tpl) return null;
  const needed = [];
  let usesURL = false;
  let hasQueryPH = false;
  let m;
  TEMPLATE_RE.lastIndex = 0;
  while ((m = TEMPLATE_RE.exec(tpl)) !== null) {
    const name = m[1];
    if (!KNOWN_PLACEHOLDERS.has(name)) return null;
    needed.push(name);
    if (name === "url") usesURL = true;
    if (name === "query") hasQueryPH = true;
  }
  const values = {
    url: info.original,
    owner: info.owner || "",
    repo: info.repo || "",
    ref: info.ref || "",
    path: info.path || "",
    tag: info.tag || "",
    file: info.file || "",
    query: info.query || "",
    scheme: "https",
    host: info.host || "github.com",
  };
  for (const name of needed) {
    if (RAW_FIELDS.has(name) && !values[name]) return null;
  }
  let out = tpl.replace(TEMPLATE_RE, function (_, name) {
    const v = values[name];
    if (RAW_FIELDS.has(name) || name === "query") return goPathEscape(v);
    return v;
  });
  if (!usesURL && info.query && !hasQueryPH) {
    out += (out.includes("?") ? "&" : "?") + info.query;
  }
  if (info.fragment) out += "#" + info.fragment;
  return validateBuiltURL(out);
}

function supportsKind(mirror, info) {
  if (!mirror || !info || info.directOnly) return false;
  const kinds = mirror.kinds || [];
  if (!kinds.includes(info.kind)) return false;
  if (mirror.style === "template") {
    return renderTemplate(mirror.template, info) !== null;
  }
  return true;
}

/** Build the probe URL for a mirror, or null when this mirror cannot serve it. */
export function mirrorURL(mirror, info) {
  if (!mirror || !info) return null;
  if (info.directOnly) return null;
  if (!supportsKind(mirror, info)) return null;
  if (mirror.style === "url") {
    if (typeof mirror.base !== "string" || !/^https:\/\//.test(mirror.base)) return null;
    return validateBuiltURL(appendFragment(ensureTrailingSlash(mirror.base) + info.original, info.fragment));
  }
  if (mirror.style === "host") {
    if (typeof mirror.base !== "string" || !/^https:\/\//.test(mirror.base)) return null;
    const q = info.query ? "?" + info.query : "";
    return validateBuiltURL(appendFragment(
      ensureTrailingSlash(mirror.base) + (info.host || "github.com") + (info.pathname || "") + q,
      info.fragment,
    ));
  }
  if (mirror.style === "template") {
    return renderTemplate(mirror.template, info);
  }
  return null;
}

/**
 * Pick the first probe URL a mirror can serve. Tries the preferred URL first,
 * then the archive fallback (some mirrors proxy archives but not raw files).
 */
export function probeURLFor(mirror, candidates) {
  for (const cand of candidates || []) {
    const info = parseProbeGithub(cand.url);
    if (!info) continue;
    const url = mirrorURL(mirror, info);
    if (url) return { url, kind: info.kind, info };
  }
  return null;
}
