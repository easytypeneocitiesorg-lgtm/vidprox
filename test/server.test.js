'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

const PORT = 4310 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${PORT}`;
let child;

function waitForServer(timeoutMs = 15000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const res = await fetch(`${BASE}/healthz`);
        if (res.ok) return resolve();
      } catch {
        /* not up yet */
      }
      if (Date.now() - start > timeoutMs) return reject(new Error('server did not start'));
      setTimeout(tick, 150);
    };
    tick();
  });
}

test.before(async () => {
  child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), RATE_LIMIT_MAX: '10000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (chunk) => process.stderr.write(`[proxy stderr] ${chunk}`));
  await waitForServer();
});

test.after(() => {
  if (child) child.kill('SIGTERM');
});

test('health check responds', async () => {
  const res = await fetch(`${BASE}/healthz`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'ok');
});

test('landing page is served', async () => {
  const res = await fetch(`${BASE}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
});

test('runtime script is served as JavaScript', async () => {
  const res = await fetch(`${BASE}/__proxy/runtime.js`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /javascript/);
  const body = await res.text();
  assert.match(body, /__proxyUrl/);
});

test('missing url parameter returns 400 with a JSON error', async () => {
  const res = await fetch(`${BASE}/proxy`, { headers: { accept: 'application/json' } });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.code, 'MISSING_URL');
});

test('malformed url is rejected with 400', async () => {
  const res = await fetch(`${BASE}/proxy?url=not-a-url`, { headers: { accept: 'application/json' } });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.code, 'INVALID_URL');
});

test('non-http protocols are rejected', async () => {
  const targets = ['ftp%3A%2F%2Fexample.com', 'file%3A%2F%2F%2Fetc%2Fpasswd', 'javascript%3Aalert(1)'];
  for (const target of targets) {
    const res = await fetch(`${BASE}/proxy?url=${target}`, { headers: { accept: 'application/json' } });
    assert.equal(res.status, 400, target);
  }
});

test('SSRF protection blocks localhost, private IPs and metadata endpoints', async () => {
  const targets = [
    'http%3A%2F%2F127.0.0.1%3A' + PORT + '%2Fhealthz',
    'http%3A%2F%2Flocalhost%2F',
    'http%3A%2F%2F169.254.169.254%2Flatest%2Fmeta-data',
    'http%3A%2F%2F10.0.0.1%2F',
    'http%3A%2F%2F%5B%3A%3A1%5D%2F',
  ];
  for (const target of targets) {
    const res = await fetch(`${BASE}/proxy?url=${target}`, { headers: { accept: 'application/json' } });
    assert.equal(res.status, 403, `${target} should be blocked`);
    const body = await res.json();
    assert.match(body.code, /PRIVATE_ADDRESS|BLOCKED_HOST/);
  }
});

test('unknown paths return a helpful 404', async () => {
  const res = await fetch(`${BASE}/nope`, { headers: { accept: 'application/json' } });
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.code, 'NOT_FOUND');
});

test('malformed request headers do not crash the server', async () => {
  const res = await fetch(`${BASE}/proxy?url=%E0%A4%A`, { headers: { accept: 'application/json' } });
  assert.ok([400, 403, 502].includes(res.status));
  const health = await fetch(`${BASE}/healthz`);
  assert.equal(health.status, 200);
});

test('proxies a real public website end to end', async (t) => {
  let res;
  try {
    res = await fetch(`${BASE}/proxy?url=${encodeURIComponent('https://example.com')}`);
  } catch (error) {
    t.skip('network unavailable: ' + error.message);
    return;
  }

  if (res.status !== 200) {
    t.skip('upstream unavailable: HTTP ' + res.status);
    return;
  }

  assert.match(res.headers.get('content-type') || '', /text\/html/);
  assert.equal(res.headers.get('x-frame-options'), null, 'X-Frame-Options must be removed');
  assert.match(res.headers.get('access-control-allow-origin') || '', /\*/);

  const html = await res.text();
  assert.match(html, /Example Domain/);
  assert.match(html, /\/__proxy\/runtime\.js/);
  assert.match(html, /window\.__PX_BASE__/);
});
