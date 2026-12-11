'use strict';

const { toProxyValue } = require('../rewrite/url');

/** Hop-by-hop and transport headers that must never be forwarded. */
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te',
  'trailer', 'transfer-encoding', 'upgrade', 'http2-settings',
]);

/**
 * Response headers removed before the response reaches the browser.
 * These either break iframe embedding, break the rewrite model, or leak
 * information about the upstream origin.
 */
const STRIPPED_RESPONSE_HEADERS = new Set([
  ...HOP_BY_HOP,
  'content-encoding', // body is decompressed by the HTTP client
  'content-length', // recomputed when buffered/rewritten
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options',
  'cross-origin-opener-policy',
  'cross-origin-embedder-policy',
  'cross-origin-resource-policy',
  'strict-transport-security',
  'expect-ct',
  'public-key-pins',
  'public-key-pins-report-only',
  'report-to',
  'reporting-endpoints',
  'nel',
  'set-cookie', // handled server-side by the cookie jar
  'link', // preload/preconnect hints would fetch the origin directly
  'alt-svc',
  'server',
  'x-powered-by',
  'x-aspnet-version',
  'x-aspnetmvc-version',
  'clear-site-data',
]);

/** Client request headers worth forwarding upstream. */
const FORWARDED_REQUEST_HEADERS = [
  'accept',
  'accept-language',
  'range',
  'if-range',
  'if-none-match',
  'if-modified-since',
  'cache-control',
  'pragma',
  'dnt',
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
];

function firstHeader(value) {
  if (Array.isArray(value)) return value[0];
  return value;
}

/**
 * Build the header set sent to the upstream server.
 */
function buildRequestHeaders(req, targetUrl, { userAgent, cookieHeader }) {
  const headers = {};

  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = firstHeader(req.headers[name]);
    if (value) headers[name] = value;
  }

  const clientAgent = firstHeader(req.headers['user-agent']);
  headers['user-agent'] = clientAgent || userAgent;
  headers.accept = headers.accept || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
  headers['accept-language'] = headers['accept-language'] || 'en-US,en;q=0.9';

  if (cookieHeader) headers.cookie = cookieHeader;

  const contentType = firstHeader(req.headers['content-type']);
  if (contentType) headers['content-type'] = contentType;

  return headers;
}

/**
 * Copy upstream response headers onto the Express response, dropping anything
 * unsafe. Returns the list of Set-Cookie values for the cookie jar.
 */
function applyResponseHeaders(res, upstreamHeaders, finalUrl, { allowOrigin = '*' } = {}) {
  const setCookies = [];

  upstreamHeaders.forEach((value, name) => {
    const lower = name.toLowerCase();

    if (lower === 'set-cookie') {
      if (Array.isArray(value)) setCookies.push(...value);
      else setCookies.push(value);
      return;
    }

    if (STRIPPED_RESPONSE_HEADERS.has(lower)) return;

    if (lower === 'location') {
      const rewritten = toProxyValue(value, finalUrl);
      if (rewritten.startsWith('/proxy?url=')) res.setHeader('location', rewritten);
      return;
    }

    try {
      res.setHeader(name, value);
    } catch {
      // Ignore headers that Node refuses (invalid names/values).
    }
  });

  res.setHeader('access-control-allow-origin', allowOrigin);
  res.setHeader('access-control-expose-headers', '*');
  res.setHeader('x-proxy-by', 'web-proxy');

  return setCookies;
}

module.exports = {
  buildRequestHeaders,
  applyResponseHeaders,
  STRIPPED_RESPONSE_HEADERS,
  HOP_BY_HOP,
};
