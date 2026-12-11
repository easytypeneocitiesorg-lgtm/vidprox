'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { isPublicIp, assertSafeUrl, SsrfError } = require('../src/security/ssrf');
const { CookieJar } = require('../src/proxy/cookieJar');

test('flags private, loopback, link-local and reserved IPv4 ranges', () => {
  const blocked = [
    '127.0.0.1', '127.10.0.5', '10.0.0.1', '172.16.5.4', '172.31.255.255',
    '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
    '240.0.0.1', '255.255.255.255', '198.18.0.1',
  ];
  for (const ip of blocked) assert.equal(isPublicIp(ip), false, `${ip} should be blocked`);
});

test('allows public IPv4 addresses', () => {
  for (const ip of ['1.1.1.1', '8.8.8.8', '93.184.215.14', '203.0.114.1']) {
    assert.equal(isPublicIp(ip), true, `${ip} should be allowed`);
  }
});

test('flags private and special IPv6 addresses', () => {
  const blocked = ['::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1'];
  for (const ip of blocked) assert.equal(isPublicIp(ip), false, `${ip} should be blocked`);
  assert.equal(isPublicIp('2606:4700:4700::1111'), true);
});

test('rejects non-http schemes and malformed URLs', async () => {
  await assert.rejects(() => assertSafeUrl('ftp://example.com'), (error) => {
    assert.ok(error instanceof SsrfError);
    assert.equal(error.code, 'UNSUPPORTED_PROTOCOL');
    return true;
  });
  await assert.rejects(() => assertSafeUrl('not a url'), SsrfError);
  await assert.rejects(() => assertSafeUrl('file:///etc/passwd'), SsrfError);
});

test('rejects localhost, metadata endpoints and private hosts', async () => {
  const targets = [
    'http://localhost/admin',
    'http://127.0.0.1:3000/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://10.0.0.5/',
    'http://192.168.0.1/',
    'http://metadata.google.internal/',
  ];
  for (const target of targets) {
    await assert.rejects(() => assertSafeUrl(target), SsrfError, target);
  }
});

test('rejects URLs carrying credentials', async () => {
  await assert.rejects(() => assertSafeUrl('http://user:pass@example.com/'), SsrfError);
});

test('blocks dangerous service ports', async () => {
  await assert.rejects(() => assertSafeUrl('http://example.com:6379/'), (error) => {
    assert.equal(error.code, 'BLOCKED_PORT');
    return true;
  });
});

test('accepts a normal public https URL', async () => {
  const url = await assertSafeUrl('https://example.com/path?a=1');
  assert.equal(url.hostname, 'example.com');
});

test('cookie jar stores, scopes and expires cookies per origin', () => {
  const jar = new CookieJar({ maxTotal: 10, ttlMs: 60000 });
  jar.store('https://a.example', ['sid=abc; Path=/; Max-Age=60', 'theme=dark'], '/');
  jar.store('https://b.example', ['other=1'], '/');

  assert.equal(jar.header('https://a.example', '/'), 'sid=abc; theme=dark');
  assert.equal(jar.header('https://b.example', '/'), 'other=1');
  assert.equal(jar.header('https://c.example', '/'), '');

  jar.store('https://a.example', ['sid=; Max-Age=0'], '/');
  assert.equal(jar.header('https://a.example', '/'), 'theme=dark');
});

test('cookie jar honours the path attribute', () => {
  const jar = new CookieJar({ maxTotal: 10, ttlMs: 60000 });
  jar.store('https://a.example', ['scoped=1; Path=/app'], '/');
  assert.equal(jar.header('https://a.example', '/other'), '');
  assert.equal(jar.header('https://a.example', '/app/page'), 'scoped=1');
});
