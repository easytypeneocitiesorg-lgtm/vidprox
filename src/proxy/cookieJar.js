'use strict';

/**
 * Bounded in-memory cookie jar.
 *
 * The browser never sees upstream cookies: they are stored here, keyed by
 * origin, and replayed on matching proxied requests. This keeps cookies working
 * for login flows and session cookies without leaking one proxied site's
 * cookies into another, and without setting cookies on the proxy domain.
 *
 * Everything is process-local and capped, because Render's free tier can sleep
 * or restart at any time. Losing the jar only means an upstream session cookie
 * has to be re-established; nothing depends on it for correctness.
 */

const MAX_TOTAL_COOKIES = Number(process.env.COOKIE_JAR_MAX || 2000);
const DEFAULT_TTL_MS = Number(process.env.COOKIE_JAR_TTL_MS || 30 * 60 * 1000);
const MAX_COOKIES_PER_ORIGIN = 40;

class CookieJar {
  constructor({ maxTotal = MAX_TOTAL_COOKIES, ttlMs = DEFAULT_TTL_MS } = {}) {
    this.maxTotal = maxTotal;
    this.ttlMs = ttlMs;
    this.origins = new Map(); // origin -> Map(name -> entry)
    this.size = 0;
  }

  static parseSetCookie(header, requestPath) {
    if (typeof header !== 'string' || !header) return null;

    const segments = header.split(';');
    const pair = segments.shift();
    const eq = pair.indexOf('=');
    if (eq <= 0) return null;

    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!name) return null;

    const entry = {
      name,
      value,
      path: '/',
      expiresAt: Date.now() + DEFAULT_TTL_MS,
      deleted: false,
    };

    let maxAgeSeconds = null;
    let expiresAt = null;

    for (const segment of segments) {
      const idx = segment.indexOf('=');
      const key = (idx === -1 ? segment : segment.slice(0, idx)).trim().toLowerCase();
      const val = idx === -1 ? '' : segment.slice(idx + 1).trim();

      if (key === 'max-age') {
        const seconds = Number.parseInt(val, 10);
        if (Number.isFinite(seconds)) maxAgeSeconds = seconds;
      } else if (key === 'expires') {
        const when = Date.parse(val);
        if (Number.isFinite(when)) expiresAt = when;
      } else if (key === 'path' && val.startsWith('/')) {
        entry.path = val;
      }
    }

    // Max-Age takes precedence over Expires (RFC 6265 section 5.3).
    if (maxAgeSeconds !== null) {
      if (maxAgeSeconds <= 0) entry.deleted = true;
      else entry.expiresAt = Date.now() + maxAgeSeconds * 1000;
    } else if (expiresAt !== null) {
      if (expiresAt <= Date.now()) entry.deleted = true;
      else entry.expiresAt = expiresAt;
    }

    return entry;
  }

  store(originKey, setCookieHeaders, requestPath) {
    if (!Array.isArray(setCookieHeaders) || setCookieHeaders.length === 0) return;

    let bucket = this.origins.get(originKey);
    if (!bucket) {
      bucket = new Map();
      this.origins.set(originKey, bucket);
    }

    for (const header of setCookieHeaders) {
      const entry = CookieJar.parseSetCookie(header, requestPath);
      if (!entry) continue;

      if (entry.deleted) {
        if (bucket.delete(entry.name)) this.size = Math.max(0, this.size - 1);
        continue;
      }

      if (!bucket.has(entry.name) && bucket.size >= MAX_COOKIES_PER_ORIGIN) {
        const oldest = bucket.keys().next().value;
        if (oldest !== undefined) bucket.delete(oldest);
        else continue;
      }

      if (!bucket.has(entry.name)) this.size += 1;
      bucket.set(entry.name, entry);
    }

    if (this.size > this.maxTotal) this.prune();
  }

  header(originKey, requestPath = '/') {
    const bucket = this.origins.get(originKey);
    if (!bucket || bucket.size === 0) return '';

    const now = Date.now();
    const parts = [];

    for (const [name, entry] of bucket) {
      if (entry.expiresAt <= now) {
        bucket.delete(name);
        this.size = Math.max(0, this.size - 1);
        continue;
      }
      if (requestPath.startsWith(entry.path) || entry.path === '/') {
        parts.push(`${name}=${entry.value}`);
      }
    }

    return parts.join('; ');
  }

  prune() {
    const now = Date.now();
    const survivors = [];

    for (const [originKey, bucket] of this.origins) {
      for (const [name, entry] of bucket) {
        if (entry.expiresAt <= now) {
          bucket.delete(name);
          this.size = Math.max(0, this.size - 1);
        }
      }
      if (bucket.size === 0) this.origins.delete(originKey);
      else for (const entry of bucket.values()) survivors.push({ originKey, name: entry.name, entry });
    }

    if (this.size <= this.maxTotal) return;

    survivors.sort((a, b) => a.entry.expiresAt - b.entry.expiresAt);
    let excess = this.size - this.maxTotal;
    for (const item of survivors) {
      if (excess <= 0) break;
      const bucket = this.origins.get(item.originKey);
      if (bucket && bucket.delete(item.name)) {
        this.size -= 1;
        excess -= 1;
      }
      if (bucket && bucket.size === 0) this.origins.delete(item.originKey);
    }
  }
}

module.exports = { CookieJar };
