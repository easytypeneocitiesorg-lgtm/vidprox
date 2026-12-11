'use strict';

/**
 * Central configuration. Every value can be overridden with an environment
 * variable so the same image can run locally and on Render without code
 * changes. Defaults are tuned for a 512 MB / 0.1 CPU Render free instance.
 */

function positiveInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function list(value) {
  if (!value) return [];
  return String(value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const config = {
  // Render injects PORT. Binding to 0.0.0.0 is required for Render to route
  // traffic to the container.
  port: positiveInt(process.env.PORT, 3000),
  host: process.env.HOST || '0.0.0.0',

  // Upstream request behaviour
  requestTimeoutMs: positiveInt(process.env.REQUEST_TIMEOUT_MS, 20000),
  bodyTimeoutMs: positiveInt(process.env.BODY_TIMEOUT_MS, 30000),
  connectTimeoutMs: positiveInt(process.env.CONNECT_TIMEOUT_MS, 10000),
  maxRedirects: positiveInt(process.env.MAX_REDIRECTS, 5),
  maxResponseBytes: positiveInt(process.env.MAX_RESPONSE_BYTES, 32 * 1024 * 1024),
  maxRewriteBytes: positiveInt(process.env.MAX_REWRITE_BYTES, 8 * 1024 * 1024),
  maxRequestBodyBytes: positiveInt(process.env.MAX_REQUEST_BODY_BYTES, 2 * 1024 * 1024),

  // Concurrency / abuse limits (all in-memory, no external infrastructure)
  maxConcurrentRequests: positiveInt(process.env.MAX_CONCURRENT_REQUESTS, 48),
  rateLimitWindowMs: positiveInt(process.env.RATE_LIMIT_WINDOW_MS, 60000),
  rateLimitMax: positiveInt(process.env.RATE_LIMIT_MAX, 240),

  // Optional: restrict which external origins may embed the proxy in an
  // iframe (comma separated, e.g. "https://mysite.com"). Empty = allow any.
  allowedEmbedOrigins: list(process.env.ALLOWED_EMBED_ORIGINS),

  // Forwarded to upstream when the client does not send a User-Agent.
  defaultUserAgent: process.env.UPSTREAM_USER_AGENT ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',

  logLevel: process.env.LOG_LEVEL || 'info',
};

module.exports = config;
