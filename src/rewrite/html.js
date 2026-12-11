'use strict';

const { rewriteCss } = require('./css');
const { toProxyValue, toAbsoluteUrl } = require('./url');

/**
 * HTML rewriter.
 *
 * Rather than blind string replacement, this walks the document tag by tag,
 * tokenizes each start tag into attributes, and rewrites only URL-bearing
 * attribute values. Raw-text elements (script/style/textarea/title/...) are
 * skipped verbatim (style contents are CSS-rewritten) so markup inside a
 * JavaScript string is never corrupted. Comments, doctypes and CDATA are
 * copied untouched.
 */

const RAW_TEXT_TAGS = new Set([
  'script', 'style', 'textarea', 'title', 'xmp', 'noembed', 'noframes', 'iframe', 'plaintext',
]);

const URL_ATTRIBUTES = new Set([
  'src', 'href', 'action', 'formaction', 'poster', 'data', 'background', 'cite', 'manifest',
  'longdesc', 'xlink:href',
]);

const SRCSET_ATTRIBUTES = new Set(['srcset', 'imagesrcset']);

const DROP_ATTRIBUTES = new Set(['integrity', 'nonce', 'crossorigin']);


const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
};

/**
 * Decode HTML character references in an attribute value.
 * Browsers decode entities before using an attribute, so `?a=1&amp;b=2` must be
 * treated as `?a=1&b=2`; otherwise the upstream server receives a parameter
 * literally named "amp;b".
 */
function decodeEntities(value) {
  if (typeof value !== 'string' || value.indexOf('&') === -1) return value;
  return value.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body) => {
    if (body[0] === '#') {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const code = Number.parseInt(isHex ? body.slice(2) : body.slice(1), isHex ? 16 : 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : match;
  });
}

function findTagEnd(html, start) {
  let quote = '';
  for (let i = start + 1; i < html.length; i++) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      // Quotes only open an attribute value after '='; treating any quote as a
      // value delimiter is safe enough and prevents premature tag termination.
      quote = ch;
      continue;
    }
    if (ch === '>') return i;
  }
  return -1;
}

/** Tokenize a single start tag (raw includes '<' and '>'). */
function tokenizeTag(raw) {
  const len = raw.length;
  let i = 1;
  while (i < len && /\s/.test(raw[i])) i++;
  const nameStart = i;
  while (i < len && !/[\s/>]/.test(raw[i])) i++;
  const name = raw.slice(nameStart, i).toLowerCase();

  const attrs = [];
  let selfClosing = false;

  while (i < len) {
    while (i < len && /\s/.test(raw[i])) i++;
    if (i >= len) break;

    const ch = raw[i];
    if (ch === '>') break;
    if (ch === '/') {
      selfClosing = true;
      i++;
      continue;
    }

    const attrStart = i;
    while (i < len && !/[\s=/>]/.test(raw[i])) i++;
    const attrName = raw.slice(attrStart, i);
    if (!attrName) {
      i++;
      continue;
    }

    let j = i;
    while (j < len && /\s/.test(raw[j])) j++;

    let value = null;
    let quote = '';
    if (raw[j] === '=') {
      j++;
      while (j < len && /\s/.test(raw[j])) j++;
      if (raw[j] === '"' || raw[j] === "'") {
        quote = raw[j];
        j++;
        const valueStart = j;
        while (j < len && raw[j] !== quote) j++;
        value = raw.slice(valueStart, j);
        if (j < len) j++; // closing quote
      } else {
        const valueStart = j;
        while (j < len && !/[\s>]/.test(raw[j])) j++;
        value = raw.slice(valueStart, j);
      }
      i = j;
    }

    attrs.push({ name: attrName, value, quote, start: attrStart, end: i });
  }

  return { name, attrs, selfClosing };
}

function rewriteSrcset(rawValue, baseUrl) {
  const value = decodeEntities(rawValue);
  // A srcset candidate list is comma separated, but data: URIs also contain
  // commas. Leave lists that contain data: untouched rather than corrupt them.
  if (/data:/i.test(value)) return value;

  return value
    .split(',')
    .map((candidate) => {
      const trimmed = candidate.trim();
      if (!trimmed) return candidate;

      const spaceIndex = trimmed.search(/\s/);
      const urlPart = spaceIndex === -1 ? trimmed : trimmed.slice(0, spaceIndex);
      const descriptor = spaceIndex === -1 ? '' : trimmed.slice(spaceIndex);

      const rewritten = toProxyValue(urlPart, baseUrl);
      if (rewritten === urlPart) return candidate;
      return ` ${rewritten}${descriptor}`;
    })
    .join(',');
}

function findBaseHref(html) {
  const re = /<base\b[^>]*>/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    const tag = tokenizeTag(match[0]);
    const href = tag.attrs.find((a) => a.name.toLowerCase() === 'href');
    if (href && href.value) return decodeEntities(href.value);
  }
  return null;
}

function buildInjection(baseUrl) {
  const literal = JSON.stringify(baseUrl).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  return '<script>window.__PX_BASE__=' + literal + ';window.__PX_PROXY__="/proxy?url=";</script>' +
    '<script src="/__proxy/runtime.js"></script>';
}

function metaDirective(attrs) {
  const equiv = attrs.find((a) => a.name.toLowerCase() === 'http-equiv');
  if (!equiv || !equiv.value) return null;
  return equiv.value.trim().toLowerCase();
}

/**
 * Rewrite a full HTML document.
 *
 * @param {string} html      Raw HTML.
 * @param {string} baseUrl   Absolute URL of the document (after redirects).
 * @param {object} [options] { injectRuntime: boolean }
 * @returns {string}
 */
function rewriteHtml(html, baseUrl, options = {}) {
  const injectRuntime = options.injectRuntime !== false;

  // Honour <base href> for relative URL resolution, then drop the tag: leaving
  // it in place would make the browser resolve URLs against the origin site
  // and bypass the proxy entirely.
  const declaredBase = findBaseHref(html);
  const effectiveBase = (declaredBase && toAbsoluteUrl(declaredBase, baseUrl)) || baseUrl;

  const injection = injectRuntime ? buildInjection(effectiveBase) : '';
  let injected = false;

  let out = '';
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);

    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      if (end === -1) {
        out += html.slice(lt);
        break;
      }
      out += html.slice(lt, end + 3);
      i = end + 3;
      continue;
    }

    if (html.startsWith('<![CDATA[', lt)) {
      const end = html.indexOf(']]>', lt + 9);
      if (end === -1) {
        out += html.slice(lt);
        break;
      }
      out += html.slice(lt, end + 3);
      i = end + 3;
      continue;
    }

    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const end = html.indexOf('>', lt);
      if (end === -1) {
        out += html.slice(lt);
        break;
      }
      out += html.slice(lt, end + 1);
      i = end + 1;
      continue;
    }

    const nameMatch = /^<\/?([a-zA-Z][a-zA-Z0-9:-]*)/.exec(html.slice(lt, lt + 64));
    if (!nameMatch) {
      out += '<';
      i = lt + 1;
      continue;
    }

    const end = findTagEnd(html, lt);
    if (end === -1) {
      out += html.slice(lt);
      break;
    }

    const rawTag = html.slice(lt, end + 1);
    const isEndTag = rawTag[1] === '/';
    const tagName = nameMatch[1].toLowerCase();

    if (isEndTag) {
      out += rawTag;
      i = end + 1;
      continue;
    }

    const tag = tokenizeTag(rawTag);

    // <base> must disappear; resolution already happened via effectiveBase.
    if (tagName === 'base') {
      i = end + 1;
      continue;
    }

    // Drop meta CSP: it would otherwise re-apply upstream restrictions.
    if (tagName === 'meta') {
      const directive = metaDirective(tag.attrs);
      if (directive === 'content-security-policy' || directive === 'content-security-policy-report-only') {
        i = end + 1;
        continue;
      }
    }

    const rebuilt = rewriteStartTag(rawTag, tag, effectiveBase);
    out += rebuilt;
    i = end + 1;

    if (tagName === 'head' && !injected && injection) {
      out += injection;
      injected = true;
    }

    if (RAW_TEXT_TAGS.has(tagName) && !tag.selfClosing) {
      const closeRe = new RegExp('</' + tagName + '\\s*>', 'i');
      const rest = html.slice(i);
      const closeMatch = closeRe.exec(rest);
      const innerEnd = closeMatch ? i + closeMatch.index : len;
      let inner = html.slice(i, innerEnd);
      if (tagName === 'style') inner = rewriteCss(inner, effectiveBase);
      out += inner;
      i = innerEnd;
      if (closeMatch) {
        out += closeMatch[0];
        i = innerEnd + closeMatch[0].length;
      }
    }
  }

  if (injection && !injected) {
    const htmlTag = /<html\b[^>]*>/i.exec(out);
    if (htmlTag) {
      const pos = htmlTag.index + htmlTag[0].length;
      out = out.slice(0, pos) + injection + out.slice(pos);
    } else {
      const doctype = /^\s*<!doctype[^>]*>/i.exec(out);
      const pos = doctype ? doctype[0].length : 0;
      out = out.slice(0, pos) + injection + out.slice(pos);
    }
  }

  return out;
}

function rewriteStartTag(rawTag, tag, baseUrl) {
  const { attrs, name: tagName } = tag;

  let out = '';
  let cursor = 0;

  for (const attr of attrs) {
    if (attr.start < cursor) continue;
    out += rawTag.slice(cursor, attr.start);
    cursor = attr.end;

    const lower = attr.name.toLowerCase();
    const result = decideAttribute(tag, lower, attr, baseUrl);

    if (result.drop) continue;
    if (result.value === undefined || result.value === attr.value) {
      out += rawTag.slice(attr.start, attr.end);
      continue;
    }

    const quote = attr.quote || '"';
    out += `${attr.name}=${quote}${result.value}${quote}`;
  }

  out += rawTag.slice(cursor);
  return out;
}

function decideAttribute(tag, name, attr, baseUrl) {
  const tagName = tag.name;
  const value = attr.value;

  if (value === null || value === '') {
    if (DROP_ATTRIBUTES.has(name)) return { drop: true };
    return {};
  }

  if (DROP_ATTRIBUTES.has(name)) return { drop: true };

  if (name === 'style') {
    const rewritten = rewriteCss(value, baseUrl);
    return { value: rewritten };
  }

  if (SRCSET_ATTRIBUTES.has(name)) {
    return { value: rewriteSrcset(value, baseUrl) };
  }

  if (URL_ATTRIBUTES.has(name)) {
    // `data` is only a URL on <object>; elsewhere it is a data-* attribute name
    // fragment, which this tokenizer would not see anyway.
    if (name === 'data' && tagName !== 'object') return {};
    return { value: toProxyValue(decodeEntities(value), baseUrl) };
  }

  // <meta http-equiv="refresh" content="0; url=...">
  if (name === 'content' && tagName === 'meta' && metaDirective(tag.attrs) === 'refresh') {
    return { value: rewriteMetaRefresh(decodeEntities(value), baseUrl) };
  }

  return {};
}

/** Rewrite the url= part of a meta refresh content value. */
function rewriteMetaRefresh(content, baseUrl) {
  return content.replace(/(\burl\s*=\s*)(['"]?)([^'";]+)\2/i, (match, prefix, quote, value) => {
    const rewritten = toProxyValue(value, baseUrl);
    if (rewritten === value) return match;
    const q = quote || "'";
    return prefix + q + rewritten + q;
  });
}

module.exports = {
  rewriteHtml,
  decodeEntities,
  rewriteStartTag,
  tokenizeTag,
  rewriteSrcset,
};
