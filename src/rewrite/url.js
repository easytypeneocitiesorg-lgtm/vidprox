'use strict';

/**
 * URL helpers shared by the HTML and CSS rewriters.
 *
 * Every proxied resource uses the same root-relative endpoint:
 *     /proxy?url=<encodeURIComponent(absoluteUrl)>
 * Root-relative URLs resolve correctly no matter which host the proxied
 * document itself is served from, which keeps the rewrite host-agnostic.
 */

const PROXY_PATH = '/proxy?url=';

/** Schemes / references that must never be rewritten. */
const PASSTHROUGH_RE = /^(?:#|data:|blob:|javascript:|mailto:|tel:|sms:|about:|magnet:|file:|filesystem:|intent:|whatsapp:|chrome:|edge:|view-source:)/i;

function isPassthrough(value) {
  return PASSTHROUGH_RE.test(value.trim());
}

function buildProxyPath(absoluteUrl) {
  return PROXY_PATH + encodeURIComponent(absoluteUrl);
}

/**
 * Resolve `value` against `baseUrl` and return a proxy path, or the original
 * value when it is not an http(s) reference (fragments, data:, mailto: ...).
 */
function toProxyValue(value, baseUrl) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  if (isPassthrough(trimmed)) return value;
  if (trimmed.startsWith(PROXY_PATH)) return value;

  let absolute;
  try {
    absolute = new URL(trimmed, baseUrl);
  } catch {
    return value;
  }

  if (absolute.protocol !== 'http:' && absolute.protocol !== 'https:') return value;

  return buildProxyPath(absolute.href);
}

/** Resolve a possibly-relative URL to an absolute http(s) URL, or null. */
function toAbsoluteUrl(value, baseUrl) {
  try {
    const url = new URL(String(value).trim(), baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.href;
  } catch {
    return null;
  }
}

/**
 * Extract a query parameter from a raw request URL without the
 * application/x-www-form-urlencoded "+ means space" transformation, so base64
 * or plus-containing destination URLs survive intact.
 */
function getRawQueryParam(rawUrl, name) {
  const qIndex = rawUrl.indexOf('?');
  if (qIndex === -1) return null;
  let hashIndex = rawUrl.indexOf('#', qIndex);
  if (hashIndex === -1) hashIndex = rawUrl.length;
  const query = rawUrl.slice(qIndex + 1, hashIndex);

  for (const pair of query.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const key = eq === -1 ? pair : pair.slice(0, eq);
    if (key !== name) continue;
    const raw = eq === -1 ? '' : pair.slice(eq + 1);
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

module.exports = {
  PROXY_PATH,
  buildProxyPath,
  toProxyValue,
  toAbsoluteUrl,
  isPassthrough,
  getRawQueryParam,
};
