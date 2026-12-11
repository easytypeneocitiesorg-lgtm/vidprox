'use strict';

const { Readable, Transform } = require('node:stream');
const { fetch, Agent } = require('undici');

const config = require('../config');
const { assertSafeUrl, safeLookup, SsrfError } = require('../security/ssrf');
const { rewriteHtml } = require('../rewrite/html');
const { rewriteCss } = require('../rewrite/css');
const { applyResponseHeaders, buildRequestHeaders } = require('./headers');
const { CookieJar } = require('./cookieJar');
const { getRawQueryParam, buildProxyPath, toAbsoluteUrl } = require('../rewrite/url');

const cookieJar = new CookieJar();

/**
 * Single shared HTTP/1.1 agent.
 *  - custom `lookup` re-validates every DNS answer at connect time (SSRF / DNS
 *    rebinding protection)
 *  - small connection pool keeps memory low on a free instance
 */
const dispatcher = new Agent({
  connect: {
    lookup: safeLookup,
    timeout: config.connectTimeoutMs,
    rejectUnauthorized: true,
  },
  connections: 48,
  pipelining: 1,
  keepAliveTimeout: 10000,
  keepAliveMaxTimeout: 30000,
  headersTimeout: config.requestTimeoutMs,
  bodyTimeout: config.bodyTimeoutMs,
});

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

class ProxyError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.expose = true;
  }
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function wantsHtml(req) {
  const accept = String(req.headers.accept || '');
  return accept.includes('text/html') || accept.includes('application/xhtml+xml');
}

function sendError(req, res, statusCode, code, message) {
  if (res.headersSent) {
    res.destroy();
    return;
  }

  res.status(statusCode);
  res.setHeader('cache-control', 'no-store');
  res.setHeader('access-control-allow-origin', '*');

  if (wantsHtml(req)) {
    const body = '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      `<title>Proxy error ${statusCode}</title>` +
      '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;' +
      'background:#0b0d12;color:#e7ecf3;font:15px/1.6 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:24px}' +
      '.card{max-width:560px;background:#141821;border:1px solid #232936;border-radius:14px;padding:28px}' +
      'h1{margin:0 0 12px;font-size:19px}p{margin:0 0 8px;color:#93a1b5}code{background:#1d2331;padding:2px 6px;' +
      'border-radius:5px;font-size:13px;color:#8fd4ff}</style></head><body><div class="card">' +
      `<h1>Proxy error ${statusCode}</h1><p>${escapeHtml(message)}</p><p><code>${escapeHtml(code)}</code></p>` +
      '</div></body></html>';
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(body);
    return;
  }

  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ error: message, code, status: statusCode }));
}

async function readAll(webStream, maxBytes, limitCode = 'RESPONSE_TOO_LARGE') {
  const reader = webStream.getReader();
  const chunks = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new ProxyError(502, limitCode, 'The upstream response is too large to process.');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* already released */
    }
  }

  return Buffer.concat(chunks, total);
}

/** Stream a body to the client without buffering it in memory. */
function streamToClient(webBody, res, maxBytes) {
  const source = Readable.fromWeb(webBody);
  let received = 0;

  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > maxBytes) {
        callback(new ProxyError(502, 'RESPONSE_TOO_LARGE', 'The upstream response exceeded the size limit.'));
        return;
      }
      callback(null, chunk);
    },
  });

  const destroy = () => {
    source.destroy();
    limiter.destroy();
  };

  res.on('close', destroy);
  source.on('error', destroy);
  limiter.on('error', destroy);

  source.pipe(limiter).pipe(res);
}

function classify(contentType) {
  const type = String(contentType || '').toLowerCase();
  if (type.includes('text/html') || type.includes('application/xhtml+xml')) return 'html';
  if (type.includes('text/css')) return 'css';
  return 'binary';
}

/**
 * Fetch the destination, following redirects manually so that every hop is
 * validated against SSRF rules and stays inside the proxy.
 */
async function fetchWithRedirects({ initialUrl, method, headers, body }) {
  let currentUrl = initialUrl;
  let currentMethod = method;
  let currentBody = body;
  let currentHeaders = { ...headers };
  let redirects = 0;

  for (;;) {
    let validated;
    try {
      validated = await assertSafeUrl(currentUrl);
    } catch (error) {
      if (error instanceof SsrfError) {
        throw new ProxyError(error.statusCode || 403, error.code, error.message);
      }
      throw error;
    }

    const origin = validated.origin;
    const cookieHeader = cookieJar.header(origin, validated.pathname);
    const requestHeaders = { ...currentHeaders };
    if (cookieHeader) requestHeaders.cookie = cookieHeader;
    else delete requestHeaders.cookie;

    // The timeout covers connection + response headers only. Once headers have
    // arrived the timer is cleared, so a slow but healthy download is not cut
    // off; stalled bodies are handled by the client's bodyTimeout instead.
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error('UPSTREAM_TIMEOUT'));
    }, config.requestTimeoutMs);

    let response;
    try {
      response = await fetch(currentUrl, {
        method: currentMethod,
        headers: requestHeaders,
        body: currentBody,
        redirect: 'manual',
        dispatcher,
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted || (error && (error.name === 'TimeoutError' || error.name === 'AbortError'))) {
        throw new ProxyError(504, 'UPSTREAM_TIMEOUT', 'The destination website took too long to respond.');
      }
      const message = error && /ERR_SSRF_BLOCKED/.test(String(error.code || error.message))
        ? 'The destination resolved to a blocked address.'
        : 'Could not connect to the destination website.';
      const status = message.includes('blocked') ? 403 : 502;
      throw new ProxyError(status, 'UPSTREAM_UNREACHABLE', message);
    } finally {
      clearTimeout(timer);
    }

    const setCookies = response.headers.getSetCookie
      ? response.headers.getSetCookie()
      : [];
    if (setCookies.length) cookieJar.store(origin, setCookies, validated.pathname);

    if (!REDIRECT_STATUSES.has(response.status)) {
      return { response, finalUrl: currentUrl, validatedUrl: validated };
    }

    const location = response.headers.get('location');
    redirects += 1;

    if (!location) {
      return { response, finalUrl: currentUrl, validatedUrl: validated };
    }

    if (redirects > config.maxRedirects) {
      if (response.body) await response.body.cancel().catch(() => {});
      throw new ProxyError(508, 'TOO_MANY_REDIRECTS', 'The destination redirected too many times.');
    }

    let nextUrl;
    try {
      nextUrl = new URL(location, currentUrl);
    } catch {
      if (response.body) await response.body.cancel().catch(() => {});
      throw new ProxyError(502, 'BAD_REDIRECT', 'The destination returned an invalid redirect.');
    }

    if (!/^https?:$/.test(nextUrl.protocol)) {
      if (response.body) await response.body.cancel().catch(() => {});
      throw new ProxyError(502, 'BAD_REDIRECT', 'The destination redirected to an unsupported protocol.');
    }

    // 303 always becomes GET; 301/302 downgrade POST to GET like browsers do.
    if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === 'POST')) {
      currentMethod = 'GET';
      currentBody = undefined;
      delete currentHeaders['content-type'];
    }

    if (response.body) await response.body.cancel().catch(() => {});
    currentUrl = nextUrl.href;
  }
}

async function proxyRequest(req, res) {
  const rawUrl = req.originalUrl || req.url || '';
  const targetParam = getRawQueryParam(rawUrl, 'url');

  if (!targetParam) {
    return sendError(req, res, 400, 'MISSING_URL',
      'Add a destination URL: /proxy?url=' + encodeURIComponent('https://example.com'));
  }

  let target;
  try {
    target = new URL(targetParam);
  } catch {
    return sendError(req, res, 400, 'INVALID_URL', 'The "url" parameter is not a valid absolute URL.');
  }

  if (!/^https?:$/.test(target.protocol)) {
    return sendError(req, res, 400, 'UNSUPPORTED_PROTOCOL', 'Only http:// and https:// URLs can be proxied.');
  }

  const method = String(req.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method)) {
    return sendError(req, res, 405, 'METHOD_NOT_ALLOWED', 'This HTTP method is not supported.');
  }

  let body;
  if (Buffer.isBuffer(req.body) && req.body.length > 0) body = req.body;

  const headers = buildRequestHeaders(req, target.href, { userAgent: config.defaultUserAgent });

  let result;
  try {
    result = await fetchWithRedirects({ initialUrl: target.href, method, headers, body });
  } catch (error) {
    if (error instanceof ProxyError) {
      return sendError(req, res, error.statusCode, error.code, error.message);
    }
    if (error instanceof SsrfError) {
      return sendError(req, res, error.statusCode || 403, error.code, error.message);
    }
    console.error('[proxy] unexpected upstream failure:', error && error.message);
    return sendError(req, res, 502, 'UPSTREAM_ERROR', 'The destination website could not be reached.');
  }

  const { response, finalUrl } = result;
  const upstreamType = response.headers.get('content-type') || '';
  const kind = classify(upstreamType);

  // Cookies are already stored; Set-Cookie is stripped by applyResponseHeaders.
  try {
    applyResponseHeaders(res, response.headers, finalUrl);
  } catch (error) {
    console.error('[proxy] header copy failed:', error && error.message);
  }

  // Optional embed allowlist. Empty by default so any site may frame the proxy.
  if (config.allowedEmbedOrigins.length > 0) {
    res.setHeader('content-security-policy',
      "frame-ancestors 'self' " + config.allowedEmbedOrigins.join(' '));
  }

  res.status(response.status);

  if (method === 'HEAD' || response.status === 204 || response.status === 304 || response.status === 205) {
    if (response.body) await response.body.cancel().catch(() => {});
    res.end();
    return;
  }

  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > config.maxResponseBytes) {
    if (response.body) await response.body.cancel().catch(() => {});
    return sendError(req, res, 502, 'RESPONSE_TOO_LARGE', 'The destination response exceeds the size limit.');
  }

  if (kind === 'html' || kind === 'css') {
    let buffer;
    try {
      buffer = await readAll(response.body, config.maxRewriteBytes, 'REWRITE_LIMIT_EXCEEDED');
    } catch (error) {
      if (error instanceof ProxyError) {
        return sendError(req, res, error.statusCode, error.code, error.message);
      }
      return sendError(req, res, 502, 'UPSTREAM_BODY_ERROR', 'The destination response could not be read.');
    }

    let text = buffer.toString('utf8');
    try {
      text = kind === 'html' ? rewriteHtml(text, finalUrl) : rewriteCss(text, finalUrl);
    } catch (error) {
      console.error('[rewrite] failed, serving original document:', error && error.message);
      text = buffer.toString('utf8');
    }

    const out = Buffer.from(text, 'utf8');
    res.setHeader('content-type', kind === 'html' ? 'text/html; charset=utf-8' : 'text/css; charset=utf-8');
    res.setHeader('content-length', String(out.length));
    res.setHeader('cache-control', 'no-store');
    res.end(out);
    return;
  }

  try {
    streamToClient(response.body, res, config.maxResponseBytes);
  } catch (error) {
    console.error('[proxy] stream failure:', error && error.message);
    if (!res.headersSent) {
      sendError(req, res, 502, 'UPSTREAM_BODY_ERROR', 'The destination response could not be read.');
    } else {
      res.destroy();
    }
  }
}

/**
 * Fallback for absolute-path requests made by proxied pages that build URLs
 * from `location.origin` (e.g. "/api/data" against the proxy host). When the
 * Referer points at a proxied URL, the request is replayed against that
 * destination's origin so such requests still work.
 */
async function refererFallback(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();

  const referer = req.headers.referer;
  if (!referer || !referer.includes('/proxy?url=')) return next();

  const proxied = getRawQueryParam(referer, 'url');
  if (!proxied) return next();

  let base;
  try {
    base = new URL(proxied);
  } catch {
    return next();
  }

  let requestPath = req.originalUrl || req.url || '/';
  if (requestPath.startsWith('/proxy')) return next();

  // Only absolute-path requests are candidates; relative asset paths are
  // already handled because every rewritten URL carries /proxy?url=...
  const composed = toAbsoluteUrl(requestPath, base.origin);
  if (!composed) return next();

  const proxiedUrl = buildProxyPath(composed);
  req.originalUrl = proxiedUrl;
  req.url = proxiedUrl;
  return proxyRequest(req, res);
}

module.exports = {
  proxyRequest,
  refererFallback,
  sendError,
  cookieJar,
  dispatcher,
  ProxyError,
};
