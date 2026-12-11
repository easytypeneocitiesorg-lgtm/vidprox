'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { rewriteHtml, rewriteSrcset } = require('../src/rewrite/html');
const { rewriteCss } = require('../src/rewrite/css');
const { toProxyValue, getRawQueryParam, buildProxyPath } = require('../src/rewrite/url');

test('rewrites common HTML URL attributes through the proxy', () => {
  const html = '<html><head><link rel="stylesheet" href="/a.css"></head>' +
    '<body><img src="img/b.png"><a href="/page?x=1">x</a>' +
    '<script src="https://cdn.example.net/lib.js"></script>' +
    '<form action="/submit"></form></body></html>';
  const out = rewriteHtml(html, 'https://example.com/dir/page.html');

  assert.match(out, /\/proxy\?url=https%3A%2F%2Fexample\.com%2Fa\.css/);
  assert.match(out, /\/proxy\?url=https%3A%2F%2Fexample\.com%2Fdir%2Fimg%2Fb\.png/);
  assert.match(out, /\/proxy\?url=https%3A%2F%2Fexample\.com%2Fpage%3Fx%3D1/);
  assert.match(out, /\/proxy\?url=https%3A%2F%2Fcdn\.example\.net%2Flib\.js/);
  assert.match(out, /\/proxy\?url=https%3A%2F%2Fexample\.com%2Fsubmit/);
});

test('leaves non-http references untouched', () => {
  const html = '<a href="#top">t</a><a href="mailto:a@b.c">m</a><img src="data:image/png;base64,AAA">' +
    '<a href="javascript:void(0)">j</a>';
  const out = rewriteHtml(html, 'https://example.com/');
  assert.match(out, /href="#top"/);
  assert.match(out, /mailto:a@b\.c/);
  assert.match(out, /data:image\/png;base64,AAA/);
  assert.match(out, /javascript:void\(0\)/);
});

test('does not rewrite markup inside script strings', () => {
  const html = '<script>var html = "<img src=\'/raw.png\'>";</script><img src="/real.png">';
  const out = rewriteHtml(html, 'https://example.com/');
  assert.ok(out.includes('"<img src=\'/raw.png\'>"'), 'script contents preserved');
  assert.match(out, /\/proxy\?url=https%3A%2F%2Fexample\.com%2Freal\.png/);
});

test('rewrites CSS url() and @import inside style blocks and style attributes', () => {
  const html = '<style>@import "base.css"; .a{background:url(../i.png)}</style>' +
    '<div style="background-image:url(/bg.jpg)"></div>';
  const out = rewriteHtml(html, 'https://example.com/css/site.css');
  assert.match(out, /@import "\/proxy\?url=https%3A%2F%2Fexample\.com%2Fcss%2Fbase\.css"/);
  assert.match(out, /url\("\/proxy\?url=https%3A%2F%2Fexample\.com%2Fi\.png"\)/);
  assert.match(out, /url\("\/proxy\?url=https%3A%2F%2Fexample\.com%2Fbg\.jpg"\)/);
});

test('honours <base href> and removes the base tag', () => {
  const html = '<head><base href="https://cdn.example.org/assets/"></head><body><img src="logo.png"></body>';
  const out = rewriteHtml(html, 'https://example.com/page');
  assert.ok(!/<base/i.test(out), 'base tag removed');
  assert.match(out, /\/proxy\?url=https%3A%2F%2Fcdn\.example\.org%2Fassets%2Flogo\.png/);
  assert.match(out, /__PX_BASE__="https:\/\/cdn\.example\.org\/assets\/"/);
});

test('strips integrity/crossorigin and meta CSP, rewrites meta refresh', () => {
  const html = '<head><meta http-equiv="Content-Security-Policy" content="default-src \'self\'">' +
    '<script src="/a.js" integrity="sha384-x" crossorigin="anonymous"></script></head>' +
    '<meta http-equiv="refresh" content="0; url=/next">';
  const out = rewriteHtml(html, 'https://example.com/');
  assert.ok(!/integrity/i.test(out));
  assert.ok(!/crossorigin/i.test(out));
  assert.ok(!/Content-Security-Policy/i.test(out));
  assert.match(out, /url='\/proxy\?url=https%3A%2F%2Fexample\.com%2Fnext'/);
});

test('injects proxy runtime before page scripts', () => {
  const html = '<html><head><script src="/app.js"></script></head><body></body></html>';
  const out = rewriteHtml(html, 'https://example.com/');
  const runtimePos = out.indexOf('/__proxy/runtime.js');
  const appPos = out.indexOf('/proxy?url=https%3A%2F%2Fexample.com%2Fapp.js');
  assert.ok(runtimePos > -1 && runtimePos < appPos, 'runtime injected before page scripts');
});

test('rewrites srcset candidates', () => {
  const out = rewriteSrcset('a.png 1x, /b.png 2x', 'https://example.com/');
  assert.match(out, /\/proxy\?url=https%3A%2F%2Fexample\.com%2Fa\.png 1x/);
  assert.match(out, /\/proxy\?url=https%3A%2F%2Fexample\.com%2Fb\.png 2x/);
});

test('rewrites standalone CSS documents', () => {
  const css = '@import url("theme.css"); body{background:url(/img/a.png)} .x{background-image:url(data:image/gif;base64,AAA)}';
  const out = rewriteCss(css, 'https://example.com/css/main.css');
  assert.match(out, /url\("\/proxy\?url=https%3A%2F%2Fexample\.com%2Fcss%2Ftheme\.css"\)/);
  assert.match(out, /url\("\/proxy\?url=https%3A%2F%2Fexample\.com%2Fimg%2Fa\.png"\)/);
  assert.match(out, /data:image\/gif;base64,AAA/);
});

test('builds stable proxy paths and decodes raw query params', () => {
  assert.equal(buildProxyPath('https://example.com/a b'), '/proxy?url=https%3A%2F%2Fexample.com%2Fa%20b');
  assert.equal(
    getRawQueryParam('/proxy?url=https%3A%2F%2Fexample.com%2F%3Fa%3D1%2Bb&x=2', 'url'),
    'https://example.com/?a=1+b'
  );
  assert.equal(toProxyValue('//cdn.example.com/x.js', 'https://example.com'), '/proxy?url=https%3A%2F%2Fcdn.example.com%2Fx.js');
});

test('decodes HTML entities in query strings before rewriting', () => {
  const html = '<link rel="stylesheet" href="/w/load.php?lang=en&amp;modules=site.styles&only=styles">' +
    '<a href="/s?q=a&#38;b=c">x</a>';
  const out = rewriteHtml(html, 'https://en.wikipedia.org/wiki/X');
  assert.match(out, /load\.php%3Flang%3Den%26modules%3Dsite\.styles%26only%3Dstyles/);
  assert.match(out, /%3Fq%3Da%26b%3Dc/);
  assert.ok(!out.includes('amp%3B'), 'entity must not leak into the proxied URL');
});
