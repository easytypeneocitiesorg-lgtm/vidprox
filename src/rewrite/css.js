'use strict';

const { toProxyValue } = require('./url');

/**
 * Rewrite CSS so that every external reference keeps flowing through the
 * proxy. Handles url(...) in any form (quoted / unquoted), @import with a
 * quoted string, and leaves data:, blob: and fragment references untouched.
 *
 * CSS escapes and exotic constructs (image-set() string variants, custom
 * properties holding naked URLs) are not rewritten; see README limitations.
 */

const URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi;
const IMPORT_RE = /@import\s+(?!url\()(["'])([^"']+)\1/gi;

function rewriteCss(css, baseUrl) {
  if (typeof css !== 'string' || css.length === 0) return css;

  // Fast bail-out: nothing to rewrite.
  if (css.indexOf('url(') === -1 && css.indexOf('@import') === -1) return css;

  let output = css.replace(URL_RE, (match, doubleQuoted, singleQuoted, bare) => {
    const value = doubleQuoted !== undefined ? doubleQuoted : singleQuoted !== undefined ? singleQuoted : bare;
    const rewritten = toProxyValue(value, baseUrl);
    if (rewritten === value) return match;
    return `url("${rewritten.replace(/"/g, '%22')}")`;
  });

  output = output.replace(IMPORT_RE, (match, quote, value) => {
    const rewritten = toProxyValue(value, baseUrl);
    if (rewritten === value) return match;
    return `@import ${quote}${rewritten}${quote}`;
  });

  return output;
}

module.exports = { rewriteCss };
