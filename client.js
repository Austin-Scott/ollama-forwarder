const http = require("http");
const https = require("https");
const { Readable } = require("stream");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// ---------- Config loader (JSON with // and /* */ comments allowed) ----------
function stripJsonComments(str) {
  return str
    .replace(/^\s*\/\/.*$/gm, "")                // // line comments
    .replace(/\/\*[\s\S]*?\*\//g, "");           // /* block comments */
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
      console.log(`[client] loaded config: ${cfgPath}`);
    } catch (e) {
      console.error(`[client] failed to read/parse ${cfgPath}:`, e.message);
      process.exit(1);
    }
  }

  // Environment overrides (same keys as config file)
  const env = process.env;
  const envCfg = {
    PORT: env.PORT,
    UPSTREAM_URL: env.UPSTREAM_URL,
    CLIENT_TOKEN: env.CLIENT_TOKEN,
    CORS_ENABLED: env.CORS_ENABLED,
    ORIGIN_ALLOW: env.ORIGIN_ALLOW,
    UPSTREAM_AUTH: env.UPSTREAM_AUTH,
    UPSTREAM_TIMEOUT_MS: env.UPSTREAM_TIMEOUT_MS,
    IGNORE_TLS_ERRORS: env.IGNORE_TLS_ERRORS,
    LOG_LEVEL: env.LOG_LEVEL,
  };

  // Merge: defaults < fileCfg < envCfg (remove undefined)
  const clean = (o) =>
    Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
  return { ...defaults, ...clean(fileCfg), ...clean(envCfg) };
}

const cfg = loadConfig(
  {
    PORT: "11434",
    UPSTREAM_URL: "http://127.0.0.1:8080",
    CLIENT_TOKEN: "",                 // set in file or env
    CORS_ENABLED: "false",
    ORIGIN_ALLOW: "*",
    UPSTREAM_AUTH: undefined,
    UPSTREAM_TIMEOUT_MS: "600000",
    IGNORE_TLS_ERRORS: "false",
    LOG_LEVEL: "info",
  },
  "client.config.json"
);

const timeoutMs = Number(cfg.UPSTREAM_TIMEOUT_MS) || 600000;
const upstreamBase = new URL(cfg.UPSTREAM_URL);
const healthUrl = new URL("/health", upstreamBase);

const logLevels = ["silent", "error", "warn", "info", "debug"];
const levelIdx = Math.max(0, logLevels.indexOf(String(cfg.LOG_LEVEL).toLowerCase()));
const log = {
  error: (...a) => levelIdx >= 1 && console.error(...a),
  warn: (...a) => levelIdx >= 2 && console.warn(...a),
  info: (...a) => levelIdx >= 3 && console.log(...a),
  debug: (...a) => levelIdx >= 4 && console.debug(...a),
};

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
    return sendJson(res, 200, { ok: true, role: "client", upstream: upstreamBase.href });
  }

  const targetUrl = buildUpstreamUrl(req.url, req);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const extra = {};
  const hasAuth = typeof req.headers["authorization"] === "string" || typeof req.headers["x-api-key"] === "string";
  if (!hasAuth && cfg.CLIENT_TOKEN) extra["authorization"] = `Bearer ${cfg.CLIENT_TOKEN}`;
  if (cfg.UPSTREAM_AUTH) extra["x-upstream-auth"] = cfg.UPSTREAM_AUTH; // rarely needed

  const headers = filterAndCloneHeaders(req, { setHostToUpstream: true, extra });
  const hasBody = !["GET", "HEAD"].includes(method.toUpperCase());
  const body = hasBody ? Readable.toWeb(req) : undefined;

  log.info(`[client:${reqId}] → ${method} ${targetUrl.href}`);

  let upstreamRes;
  try {
    const fetchOpts = { method, headers, body, duplex: "half", signal: controller.signal };
    if (String(cfg.IGNORE_TLS_ERRORS).toLowerCase() === "true" && targetUrl.protocol === "https:") {
      fetchOpts.agent = new https.Agent({ rejectUnauthorized: false });
    }
    upstreamRes = await fetch(targetUrl, fetchOpts);
  } catch (err) {
    clearTimeout(timer);
    if (err.name === "AbortError") {
      log.error(`[client:${reqId}] timeout after ${timeoutMs}ms`);
      return sendJson(res, 504, { error: { message: "Upstream timeout" } });
    }
    log.error(`[client:${reqId}] fetch error:`, err);
    return sendJson(res, 502, { error: { message: "Bad gateway", detail: String(err) } });
  } finally {
    clearTimeout(timer);
  }

  writeHeadFromUpstream(res, upstreamRes);

  if (upstreamRes.body) {
    const nodeStream = Readable.fromWeb(upstreamRes.body);
    nodeStream.on("error", (e) => {
      log.error(`[client:${reqId}] stream error:`, e);
      try { res.destroy(e); } catch {}
    });
    nodeStream.pipe(res);
  } else {
    res.end();
  }
}

http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    log.error(`[client] fatal:`, e);
    try { sendJson(res, 500, { error: { message: "Internal error", detail: String(e) } }); } catch {}
  });
}).listen(Number(cfg.PORT), () => {
  console.log(`[ollama-client-proxy] listening on :${cfg.PORT} → ${cfg.UPSTREAM_URL}`);
});

const healthHeaders = new Headers();
if (cfg.CLIENT_TOKEN) healthHeaders.set("authorization", `Bearer ${cfg.CLIENT_TOKEN}`);
if (cfg.UPSTREAM_AUTH) healthHeaders.set("x-upstream-auth", cfg.UPSTREAM_AUTH);

async function pingUpstreamHealth() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const opts = { method: "GET", headers: healthHeaders, signal: controller.signal };
    if (String(cfg.IGNORE_TLS_ERRORS).toLowerCase() === "true" && healthUrl.protocol === "https:") {
      opts.agent = new https.Agent({ rejectUnauthorized: false });
    }
    const res = await fetch(healthUrl, opts);
    if (!res.ok) {
      log.warn(`[client:health] upstream responded with ${res.status}`);
    } else {
      log.debug(`[client:health] upstream healthy (${res.status})`);
    }
  } catch (err) {
    if (err.name === "AbortError") {
      log.warn(`[client:health] upstream health check timed out after ${timeoutMs}ms`);
    } else {
      log.warn(`[client:health] upstream health check failed: ${err}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

pingUpstreamHealth().catch(() => {});
const interval = setInterval(() => {
  pingUpstreamHealth().catch(() => {});
}, 10000);
if (interval.unref) interval.unref();
