'use strict';

/**
 * Minimal in-process abuse protection. No Redis, no external store: just two
 * bounded maps that are periodically pruned. Limits are deliberately generous
 * for normal browsing (a page pulls dozens of assets) but stop trivial floods.
 */

const config = require('../config');

const rateBuckets = new Map(); // ip -> { count, resetAt }
let inFlight = 0;

function clientIp(req) {
  // Render terminates TLS and sets X-Forwarded-For; trust the first hop only.
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : 'unknown';
}

function rateLimit(req, res, next) {
  const now = Date.now();
  const ip = clientIp(req);
  let bucket = rateBuckets.get(ip);

  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + config.rateLimitWindowMs };
    rateBuckets.set(ip, bucket);
  }

  bucket.count += 1;

  if (bucket.count > config.rateLimitMax) {
    const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.setHeader('retry-after', String(retryAfter));
    res.setHeader('cache-control', 'no-store');
    res.status(429).json({
      error: 'Rate limit exceeded. Please slow down.',
      code: 'RATE_LIMITED',
      status: 429,
      retryAfter,
    });
    return;
  }

  next();
}

function concurrencyGuard(req, res, next) {
  if (inFlight >= config.maxConcurrentRequests) {
    res.setHeader('retry-after', '2');
    res.setHeader('cache-control', 'no-store');
    res.status(503).json({
      error: 'The proxy is busy. Please retry shortly.',
      code: 'SERVER_BUSY',
      status: 503,
    });
    return;
  }

  inFlight += 1;
  let released = false;

  const release = () => {
    if (released) return;
    released = true;
    inFlight = Math.max(0, inFlight - 1);
  };

  res.on('finish', release);
  res.on('close', release);
  next();
}

// Prune stale rate-limit buckets so the map cannot grow without bound.
const pruneTimer = setInterval(() => {
  const now = Date.now();
  for (const [ip, bucket] of rateBuckets) {
    if (bucket.resetAt <= now) rateBuckets.delete(ip);
  }
}, 60000);
if (pruneTimer.unref) pruneTimer.unref();

module.exports = {
  rateLimit,
  concurrencyGuard,
  clientIp,
  stats: () => ({ inFlight, trackedIps: rateBuckets.size }),
};
