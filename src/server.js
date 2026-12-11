'use strict';

const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const express = require('express');

const config = require('./config');
const { proxyRequest, refererFallback, sendError } = require('./proxy/proxyHandler');
const { rateLimit, concurrencyGuard, stats } = require('./middleware/limits');

const app = express();
const runtimeSource = fs.readFileSync(path.join(__dirname, 'client', 'runtime.js'), 'utf8');

app.disable('x-powered-by');
app.set('trust proxy', 1);

// Only the proxy endpoint needs a body; cap it so a large upload cannot exhaust
// memory on a 512 MB instance.
app.use('/proxy', express.raw({ type: () => true, limit: config.maxRequestBodyBytes }));

app.use((req, res, next) => {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer-when-downgrade');
  next();
});

app.get('/healthz', (_req, res) => {
  res.setHeader('cache-control', 'no-store');
  res.json({ status: 'ok', uptime: Math.round(process.uptime()), ...stats() });
});

// Injected browser runtime. Cacheable: the URL is static and versioned by
// deployment.
app.get('/__proxy/runtime.js', (_req, res) => {
  res.setHeader('content-type', 'application/javascript; charset=utf-8');
  res.setHeader('cache-control', 'public, max-age=3600');
  res.end(runtimeSource);
});

app.get('/favicon.ico', (_req, res) => res.status(204).end());

// Proxy endpoint. Every method is supported so proxied form submissions work.
app.all('/proxy', rateLimit, concurrencyGuard, (req, res) => {
  proxyRequest(req, res).catch((error) => {
    console.error('[proxy] unhandled handler error:', error && error.stack);
    sendError(req, res, 500, 'INTERNAL_ERROR', 'The proxy encountered an unexpected error.');
  });
});

// Absolute-path requests emitted by proxied pages are replayed against the
// destination from the Referer, keeping SPAs inside the proxy.
app.use(refererFallback);

app.get('/', (req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(landingPage());
});

app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') {
    return sendError(req, res, 404, 'NOT_FOUND',
      'Unknown path. Use /proxy?url=<encoded destination URL> to proxy a website.');
  }
  return next();
});

// Central error handler (body-parser limits, malformed requests, ...).
app.use((error, req, res, _next) => {
  if (res.headersSent) {
    res.destroy();
    return;
  }

  const status = error && error.status ? error.status : 500;
  const code = error && error.type === 'entity.too.large' ? 'BODY_TOO_LARGE'
    : error && error.type === 'entity.parse.failed' ? 'MALFORMED_REQUEST'
      : 'BAD_REQUEST';
  const message = code === 'BODY_TOO_LARGE'
    ? 'The request body is too large.'
    : 'The request could not be processed.';

  if (status >= 500) console.error('[server] error:', error && error.message);
  sendError(req, res, status >= 400 ? status : 400, code, message);
});

const server = http.createServer(app);

// Keep sockets sane behind Render's edge proxy.
server.headersTimeout = 25000;
server.requestTimeout = 120000;
server.keepAliveTimeout = 20000;

server.listen(config.port, config.host, () => {
  console.log(`[server] web proxy listening on http://${config.host}:${config.port}`);
});

process.on('unhandledRejection', (reason) => {
  console.error('[server] unhandled rejection:', reason && (reason.stack || reason));
});

process.on('uncaughtException', (error) => {
  console.error('[server] uncaught exception:', error && (error.stack || error));
});

process.on('SIGTERM', () => {
  console.log('[server] SIGTERM received, closing');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 8000).unref();
});

function landingPage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Web Proxy Service</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:#080a0f;color:#e8eef7;font:15px/1.65 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.wrap{max-width:900px;margin:0 auto;padding:48px 22px 80px}
h1{font-size:30px;margin:0 0 10px;letter-spacing:-.02em}
h2{font-size:16px;text-transform:uppercase;letter-spacing:.08em;color:#7f8ea3;margin:38px 0 12px}
p{color:#9fb0c4;margin:0 0 14px}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px}
pre{background:#11151d;border:1px solid #1e2532;border-radius:10px;padding:16px;overflow:auto;color:#b9d7ff}
.badge{display:inline-block;background:#0f2b1d;color:#5fe0a0;border:1px solid #1d5c3c;padding:3px 10px;border-radius:999px;font-size:12px;letter-spacing:.04em}
table{width:100%;border-collapse:collapse;font-size:14px}
td{padding:8px 10px;border-bottom:1px solid #171d27;vertical-align:top}
td:first-child{color:#8ea0b6;width:180px}
a{color:#6fb8ff}
</style>
</head>
<body><div class="wrap">
<span class="badge">ONLINE</span>
<h1>Web Proxy Service</h1>
<p>A lightweight reverse proxy that fetches remote websites and serves them from this origin, so any site can embed them in an iframe without its own backend.</p>

<h2>Endpoint</h2>
<pre>GET /proxy?url=&lt;encodeURIComponent(destination URL)&gt;</pre>
<p>Example: <a href="/proxy?url=${encodeURIComponent('https://example.com')}">/proxy?url=${escapeForHtml(encodeURIComponent('https://example.com'))}</a></p>

<h2>Iframe usage</h2>
<pre>&lt;iframe
  src="https://YOUR-PROXY.onrender.com/proxy?url=https%3A%2F%2Fexample.com"
  width="100%" height="600" frameborder="0"&gt;
&lt;/iframe&gt;</pre>

<h2>Status</h2>
<table>
<tr><td>Health check</td><td><a href="/healthz">/healthz</a></td></tr>
<tr><td>Injected runtime</td><td><a href="/__proxy/runtime.js">/__proxy/runtime.js</a></td></tr>
<tr><td>Supported schemes</td><td>http, https</td></tr>
<tr><td>Notes</td><td>Authentication, service workers and strict security policies on some destinations cannot be proxied.</td></tr>
</table>
</div></body></html>`;
}

function escapeForHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
