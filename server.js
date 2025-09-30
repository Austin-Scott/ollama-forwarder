const http = require("http");
const { Readable } = require("stream");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// ---------- Config loader (JSON with // and /* */ comments allowed) ----------
function stripJsonComments(str) {
  return str
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
}
function loadConfig(defaults, filenameGuess) {
  const cfgPath = process.env.CONFIG
    ? path.resolve(process.cwd(), process.env.CONFIG)
    : path.resolve(process.cwd(), filenameGuess);

  let fileCfg = {};
  if (fs.existsSync(cfgPath)) {
    try {
      const raw = fs.readFileSync(cfgPath, "utf8");
      fileCfg = JSON.parse(stripJsonComments(raw));
      console.log(`[server] loaded config: ${cfgPath}`);
    } catch (e) {
      console.error(`[server] failed to read/parse ${cfgPath}:`, e.message);
      process.exit(1);
    }
  }

  const env = process.env;
  const envCfg = {
    PORT: env.PORT,
    UPSTREAM_URL: env.UPSTREAM_URL,
    PROXY_KEYS: env.PROXY_KEYS,
    ALLOW_UNAUTH: env.ALLOW_UNAUTH,
    UPSTREAM_AUTH: env.UPSTREAM_AUTH,
    CORS_ENABLED: env.CORS_ENABLED,
    ORIGIN_ALLOW: env.ORIGIN_ALLOW,
    UPSTREAM_TIMEOUT_MS: env.UPSTREAM_TIMEOUT_MS,
    LOG_LEVEL: env.LOG_LEVEL,
  };

  const clean = (o) =>
    Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
  return { ...defaults, ...clean(fileCfg), ...clean(envCfg) };
}

const cfg = loadConfig(
  {
    PORT: "8080",
    UPSTREAM_URL: "http://127.0.0.1:11434",
    PROXY_KEYS: "abc123,def456",
    ALLOW_UNAUTH: "false",
    UPSTREAM_AUTH: undefined,
    CORS_ENABLED: "true",
    ORIGIN_ALLOW: "*",
    UPSTREAM_TIMEOUT_MS: "600000",
    LOG_LEVEL: "info",
  },
  "server.config.json"
);

const timeoutMs = Number(cfg.UPSTREAM_TIMEOUT_MS) || 600000;
const upstreamBase = new URL(cfg.UPSTREAM_URL);
const allowUnauth = String(cfg.ALLOW_UNAUTH).toLowerCase() === "true";

const logLevels = ["silent", "error", "warn", "info", "debug"];
const levelIdx = Math.max(0, logLevels.indexOf(String(cfg.LOG_LEVEL).toLowerCase()));
const log = {
  error: (...a) => levelIdx >= 1 && console.error(...a),
  warn: (...a) => levelIdx >= 2 && console.warn(...a),
  info: (...a) => levelIdx >= 3 && console.log(...a),
  debug: (...a) => levelIdx >= 4 && console.debug(...a),
};

const acceptedTokens = String(cfg.PROXY_KEYS)
  .split(",").map((s) => s.trim()).filter(Boolean);

const HOP_BY_HOP = new Set(
  ["connection","keep-alive","proxy-authenticate","proxy-authorization","te","trailers","transfer-encoding","upgrade"]
    .map((h) => h.toLowerCase())
);

function corsHeaders(origin) {
  const allowList = cfg.ORIGIN_ALLOW === "*" ? ["*"] : String(cfg.ORIGIN_ALLOW).split(",").map(s=>s.trim());
  const allowedOrigin = cfg.ORIGIN_ALLOW === "*"
    ? "*"
    : (allowList.includes(origin) ? origin : allowList[0] || origin || "*");
  return {
    "access-control-allow-origin": allowedOrigin,
    "access-control-allow-headers": "authorization, content-type, x-api-key",
    "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "access-control-expose-headers": "*",
    "access-control-allow-credentials": "true",
  };
}

function getAuthToken(req) {
  const auth = req.headers["authorization"];
  const xkey = req.headers["x-api-key"];
  if (xkey && typeof xkey === "string") return xkey.trim();
  if (!auth || typeof auth !== "string") return null;
  const parts = auth.trim().split(/\s+/);
  if (parts.length === 1) return parts[0];
  if (parts.length >= 2 && /^bearer$/i.test(parts[0])) return parts.slice(1).join(" ");
  return auth.trim();
}

function isTokenAccepted(token) {
  if (!token || acceptedTokens.length === 0) return false;
  return acceptedTokens.some((t) => {
    const a = Buffer.from(t);
    const b = Buffer.from(token);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  });
}

function buildUpstreamUrl(reqUrl, req) {
  const incoming = new URL(reqUrl, `http://${req.headers.host}`);
  return new URL(incoming.pathname + incoming.search, upstreamBase);
}

function filterAndCloneHeaders(req, { setHostToUpstream = true, extra = {} } = {}) {
  const h = new Headers();
  for (const [rawKey, value] of Object.entries(req.headers)) {
    if (value == null) continue;
    const key = rawKey.toLowerCase();
    if (HOP_BY_HOP.has(key)) continue;
    if (key === "host" && setHostToUpstream) continue;
    const vals = Array.isArray(value) ? value : [value];
    for (const v of vals) h.append(key, String(v));
  }
  if (setHostToUpstream) h.set("host", upstreamBase.host);

  const prior = (req.headers["x-forwarded-for"] || "").toString();
  const clientIp = req.socket?.remoteAddress || "";
  h.set("x-forwarded-for", [prior, clientIp].filter(Boolean).join(", "));
  h.set("x-forwarded-proto", (req.headers["x-forwarded-proto"] || (req.socket?.encrypted ? "https" : "http")).toString());
  h.set("x-forwarded-host", req.headers["host"] || "");

  for (const [k, v] of Object.entries(extra)) {
    if (v === null || v === undefined) h.delete(k.toLowerCase());
    else h.set(k.toLowerCase(), v);
  }
  return h;
}

function writeHeadFromUpstream(res, upstreamRes) {
  const hdrs = {};
  upstreamRes.headers.forEach((v, k) => {
    if (HOP_BY_HOP.has(k)) return;
    hdrs[k] = v;
  });
  res.writeHead(upstreamRes.status, hdrs);
}

function sendJson(res, code, obj, extraHeaders = {}) {
  const payload = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(payload.length),
    ...extraHeaders,
  });
  res.end(payload);
}

async function handle(req, res) {
  const reqId = crypto.randomUUID();
  const origin = req.headers.origin || "";
  const method = req.method || "GET";

  if (String(cfg.CORS_ENABLED).toLowerCase() === "true") {
    const ch = corsHeaders(String(origin));
    if (method === "OPTIONS") {
      res.writeHead(204, ch);
      return res.end();
    }
    for (const [k, v] of Object.entries(ch)) res.setHeader(k, v);
  }

  if (["/health","/status","/healthz"].includes(req.url)) {
    return sendJson(res, 200, { ok: true, role: "server", upstream: upstreamBase.href });
  }

  const token = getAuthToken(req);
  if (!isTokenAccepted(token)) {
    if (!allowUnauth) {
      return sendJson(res, 401, { error: { message: "Unauthorized", type: "auth_error" } }, {
        "www-authenticate": 'Bearer realm="llm-proxy"',
      });
    } else {
      log.warn(`[server:${reqId}] ALLOW_UNAUTH=true: proceeding without valid auth`);
    }
  }

  const targetUrl = buildUpstreamUrl(req.url, req);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const extra = { authorization: undefined };
  if (cfg.UPSTREAM_AUTH) extra["authorization"] = cfg.UPSTREAM_AUTH;

  const headers = filterAndCloneHeaders(req, { setHostToUpstream: true, extra });
  const hasBody = !["GET", "HEAD"].includes(method.toUpperCase());
  const body = hasBody ? Readable.toWeb(req) : undefined;

  log.info(`[server:${reqId}] → ${method} ${targetUrl.href}`);

  let upstreamRes;
  try {
    upstreamRes = await fetch(targetUrl, { method, headers, body, duplex: "half", signal: controller.signal });
  } catch (err) {
    clearTimeout(timer);
    if (err.name === "AbortError") {
      log.error(`[server:${reqId}] upstream timeout after ${timeoutMs}ms`);
      return sendJson(res, 504, { error: { message: "Upstream timeout", type: "timeout" } });
    }
    log.error(`[server:${reqId}] upstream fetch error:`, err);
    return sendJson(res, 502, { error: { message: "Bad gateway", detail: String(err) } });
  } finally {
    clearTimeout(timer);
  }

  writeHeadFromUpstream(res, upstreamRes);

  if (upstreamRes.body) {
    const nodeStream = Readable.fromWeb(upstreamRes.body);
    nodeStream.on("error", (e) => {
      log.error(`[server:${reqId}] stream error:`, e);
      try { res.destroy(e); } catch {}
    });
    nodeStream.pipe(res);
  } else {
    res.end();
  }
}

http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    log.error(`[server] fatal:`, e);
    try { sendJson(res, 500, { error: { message: "Internal error", detail: String(e) } }); } catch {}
  });
}).listen(Number(cfg.PORT), () => {
  console.log(`[ollama-server-gateway] listening on :${cfg.PORT} → ${cfg.UPSTREAM_URL}`);
});
