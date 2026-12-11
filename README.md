# Web Proxy Service

A lightweight, security-hardened reverse web proxy built for **Render's free web service tier**.
It fetches a remote website on the server, rewrites its URLs, and serves the result from your own
domain so that any other website can display that destination inside an ordinary `<iframe>`.

```
https://YOUR-PROXY.onrender.com/proxy?url=https%3A%2F%2Fexample.com
```

- **Stack:** Node.js 20, Express 4, undici (HTTP client). No database, no Redis, no disk, one process.
- **Footprint:** two runtime dependencies, no build step, binds to `0.0.0.0:$PORT`.
- **Security:** SSRF protection with DNS validation at connect time, private/metadata IP blocking,
  rate limiting, concurrency caps, timeouts, response size limits, redirect caps.

---

## 1. Deploy to Render (free tier)

| Setting | Value |
| --- | --- |
| Service type | **Web Service** |
| Runtime / environment | **Node** |
| Build command | `npm install` |
| Start command | `npm start` |
| Root directory | *(leave empty — repository root)* |
| Plan | **Free** |
| Health check path | `/healthz` |
| Environment variables | *(none required — optional ones in section 6)* |

`package.json` pins `engines.node` to `>=20 <23`; Render's Node runtime uses a compatible release.
No persistent disk, background worker, database or paid add-on is used.

`render.yaml` in the repository root declares the same configuration if you prefer a Blueprint deploy.

### Steps

1. Create a new **empty** GitHub repository (no README, no .gitignore).
2. Unzip `web-proxy.zip` and upload/push its contents so `package.json` sits at the repository root.
3. In Render: **New + → Web Service → Build and deploy from a Git repository**, connect the repo.
4. Render should detect `render.yaml`. If it asks for settings manually, enter the table above.
5. Click **Deploy**. First build takes 1–3 minutes.
6. Copy the public URL, e.g. `https://my-proxy-a1b2.onrender.com`.
7. Verify: open `https://YOUR-PROXY.onrender.com/healthz` → `{"status":"ok",...}`
   and `https://YOUR-PROXY.onrender.com/proxy?url=https%3A%2F%2Fexample.com` → the Example Domain page.

> The free instance **sleeps after ~15 minutes of inactivity**. The first request afterwards can take
> 30–60 seconds while it cold-starts. This is expected and handled gracefully by the proxy (and by the
> bundled demo page, which waits up to 45s).

---

## 2. Use it from another website

The integrating site needs only two things: your proxy URL and the destination URL. No backend,
no npm packages, no build step.

### Static iframe

```html
<iframe
  src="https://YOUR-PROXY.onrender.com/proxy?url=https%3A%2F%2Fexample.com"
  width="100%"
  height="600"
  frameborder="0"
  loading="lazy"
  allow="autoplay; fullscreen; encrypted-media"
  allowfullscreen>
</iframe>
```

### Changing the destination with JavaScript

```html
<iframe id="view" style="width:100%;height:600px;border:0"></iframe>
<script>
  const PROXY = "https://YOUR-PROXY.onrender.com";
  const destination = "https://videoplayer-ebon.vercel.app";

  document.getElementById("view").src =
    PROXY + "/proxy?url=" + encodeURIComponent(destination);
</script>
```

Always pass the destination through `encodeURIComponent` — the proxy expects a percent-encoded
absolute URL in the `url` query parameter, exactly like the examples above.

A complete, styled, self-contained example is provided separately as `index.html`.

---

## 3. Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /proxy?url=<encoded>` | Proxy any http(s) resource (HTML, CSS, JS, images, fonts, JSON, media…). `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`, `HEAD` are also forwarded so proxied form submissions work. |
| `GET /healthz` | Health check / readiness probe. |
| `GET /__proxy/runtime.js` | Browser runtime injected into proxied HTML documents. |
| `GET /` | Human-readable landing page with usage notes. |

Errors are returned with a matching HTTP status and a `code` field. Content negotiation applies:
HTML pages get a styled error page, everything else gets JSON.

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `MISSING_URL` / `INVALID_URL` / `UNSUPPORTED_PROTOCOL` | Bad request. |
| 403 | `PRIVATE_ADDRESS` / `BLOCKED_HOST` / `BLOCKED_PORT` | SSRF protection rejected the destination. |
| 429 | `RATE_LIMITED` | Per-IP rate limit exceeded. |
| 502 | `UPSTREAM_UNREACHABLE` / `UPSTREAM_ERROR` / `RESPONSE_TOO_LARGE` | Destination could not be fetched. |
| 503 | `SERVER_BUSY` | Concurrency cap reached (free-tier protection). |
| 504 | `UPSTREAM_TIMEOUT` | Destination did not respond in time. |
| 508 | `TOO_MANY_REDIRECTS` | Redirect chain exceeded the limit. |

---

## 4. How the proxy works

1. **Validation** — the destination must be `http`/`https`, must not carry credentials, must not use a
   blocked port, and must resolve only to public IP addresses.
2. **Fetch** — the request is fetched server-side with a browser-like header set and a timeout.
   Redirects are followed manually (max 5), and **every hop is re-validated** against the same SSRF
   rules. The client therefore never sees a redirect that would bypass the proxy.
3. **Rewrite** — HTML is tokenized tag by tag and each URL-bearing attribute is resolved against the
   document's real URL (including `<base href>`) and rewritten to `/proxy?url=…`:
   `src`, `href`, `srcset`/`imagesrcset`, `action`, `formaction`, `poster`, `data`, `background`,
   `cite`, `manifest`, `longdesc`, `xlink:href`, `style` attributes, `<style>` blocks, meta refresh,
   plus CSS `url()` and `@import` inside stylesheets. `data:`, `blob:`, `mailto:`, `tel:`, `#fragment`
   and `javascript:` references are left alone. Markup inside `<script>` strings is never touched.
4. **Runtime shim** — every HTML document gets a small script that patches `fetch`,
   `XMLHttpRequest`, element URL properties, `setAttribute` and a `MutationObserver`, so URLs created
   by JavaScript at runtime (SPA routes, `innerHTML`, lazy images) also go through the proxy.
5. **Headers** — `X-Frame-Options`, `Content-Security-Policy`, CORP/COEP/COOP, `Link` preload hints,
   `Content-Encoding` and `Content-Length` are removed; `Access-Control-Allow-Origin: *` is added;
   `Location` values are rewritten. This is what makes iframe embedding work.
6. **Streaming** — non-HTML bodies are piped straight to the client with backpressure, so images,
   fonts and media are never fully buffered in memory. `Range` requests are forwarded, so video
   seeking works (`206 Partial Content` + `Content-Range` are preserved).
7. **Cookies** — `Set-Cookie` is captured into a bounded in-memory jar keyed by destination origin and
   replayed on later requests to that origin. Upstream cookies never leak to other proxied sites and
   are never set on the proxy domain.

### Fallback for absolute-path requests

Some scripts build URLs from `location.origin`, producing requests like `/api/data` against the proxy
host. When such a request arrives with a `Referer` pointing at a proxied URL, the proxy replays it
against that destination's origin. Combined with the runtime shim, this keeps most SPAs working.

---

## 5. Security model

- **SSRF:** scheme allowlist, credential rejection, dangerous-port blocklist, hostname blocklist
  (`localhost`, `*.local`, `*.internal`, metadata hostnames), full private/reserved IPv4 and IPv6 range
  checks (RFC1918, loopback, link-local incl. `169.254.169.254`, CGNAT, ULA, multicast, TEST-NET,
  IPv4-mapped IPv6, NAT64), DNS resolution with all-answers validation, and a validating `lookup`
  hook in the socket factory so the IP actually connected to is re-checked (DNS-rebinding defence).
  Redirects are validated hop by hop.
- **Abuse:** per-IP sliding-window rate limit (default 240 req/min), global concurrency cap (48),
  max redirects, request/response timeouts, request body limit (2 MB), response size limit (32 MB
  streamed, 8 MB for rewritten documents).
- **Error hygiene:** no stack traces, environment variables or filesystem paths are returned;
  unexpected failures are logged server-side and surfaced as generic 502/500 responses.
- **Open but not internal:** any public website can be proxied (no manual allowlist), but private
  networks, loopback and cloud metadata are unreachable.

The proxy does **not** bypass authentication, paywalls or access controls. It fetches public content
the same way a browser would, without credentials.

---

## 6. Configuration

All optional. Set them as Render environment variables.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Injected by Render automatically. |
| `HOST` | `0.0.0.0` | Bind address. |
| `REQUEST_TIMEOUT_MS` | `20000` | Upstream response-header timeout. |
| `BODY_TIMEOUT_MS` | `30000` | Upstream body idle timeout. |
| `CONNECT_TIMEOUT_MS` | `10000` | TCP connect timeout. |
| `MAX_REDIRECTS` | `5` | Redirect chain limit. |
| `MAX_RESPONSE_BYTES` | `33554432` | Streamed response cap (32 MB). |
| `MAX_REWRITE_BYTES` | `8388608` | Cap for HTML/CSS that gets buffered and rewritten (8 MB). |
| `MAX_REQUEST_BODY_BYTES` | `2097152` | Proxied upload cap (2 MB). |
| `MAX_CONCURRENT_REQUESTS` | `48` | Global in-flight cap. |
| `RATE_LIMIT_MAX` | `240` | Requests per IP per window. |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate-limit window. |
| `ALLOWED_EMBED_ORIGINS` | *(empty = any)* | Comma-separated origins allowed to frame the proxy. When set, a `frame-ancestors` CSP is emitted. |
| `COOKIE_JAR_MAX` | `2000` | Max cookies kept in memory. |
| `COOKIE_JAR_TTL_MS` | `1800000` | Cookie TTL (30 min). |
| `UPSTREAM_USER_AGENT` | Chrome UA string | Used when the client sends no User-Agent. |

---

## 7. Free-tier behaviour and deliberate trade-offs

| Constraint | How it is handled |
| --- | --- |
| 512 MB RAM | Streaming for all non-HTML bodies; caps on buffered HTML/CSS, request bodies, cookies, rate-limit buckets; 48-connection pool. |
| 0.1 CPU | Two dependencies, no template engine, no parser library — rewriting is a single-pass tokenizer; no response compression (saves CPU at the cost of bandwidth). |
| Sleeps when idle | No state is required to serve a request; nothing depends on a warm process. Cold start is a plain Node boot. |
| Ephemeral filesystem | Nothing is written to disk. No cache directory, no uploads. |
| Single instance | The cookie jar, rate limiter and concurrency counter are per-process only. This is intentional: they are caches/guards, not sources of truth. |
| Restarts | Cookie jar and rate-limit state reset; requests still work, users may need to re-authenticate to a proxied site. |
| Upstream failures | Every fetch is wrapped; failures become 502/504 responses and never crash the process. |

There is **no persistent cache**. A disk or Redis-backed cache would either need a paid disk/add-on or
break on redeploy, so the proxy relies on the browser's own HTTP cache plus upstream `Cache-Control`
headers. HTML/CSS responses are sent with `cache-control: no-store` because their rewritten contents
depend on the request URL.

---

## 8. Known limitations

These are inherent to proxying arbitrary sites through an iframe; none of them are silent failures —
the affected resource simply does not load.

- **Sites that refuse to be framed** in ways that survive rewriting, or that detect proxying
  (Cloudflare bot challenges, aggressive anti-bot systems) will return their own error page.
- **Service workers** cannot be registered through the proxy (different origin); pages that depend on
  them for offline/routing behaviour degrade.
- **WebSocket** and **EventSource** connections are not proxied. Live dashboards using them will not
  update.
- **Authentication**: cookie-based sessions generally work via the server-side jar, but OAuth popups,
  SSO redirects to third-party identity providers, CAPTCHAs and WebAuthn usually do not. Login flows
  are explicitly not bypassed.
- **JavaScript that hard-codes absolute origins** in strings, or uses APIs the shim does not patch
  (`import()` of absolute URLs, `navigator.sendBeacon` with absolute URLs, worker scripts), can escape
  the proxy and fail under CORS. The shim covers `fetch`, `XMLHttpRequest`, DOM URL properties,
  `setAttribute` and dynamically inserted markup.
- **`:root`-relative and `blob:` URLs** produced at runtime by media players (HLS/DASH via MSE) are not
  proxied; such players may not play.
- **CSS edge cases**: escaped selectors/URLs and `image-set("…")` string forms are not rewritten.
- **Subresource integrity** attributes are stripped (they cannot match rewritten content), which is a
  deliberate correctness trade-off, not a security feature.
- **Sites behind strict CSP with nonces** may behave oddly because the upstream CSP is removed (required
  for the page to render at all through a proxy).
- **Large downloads**: responses over 32 MB are cut off; HTML/CSS over 8 MB is rejected rather than
  buffered.
- **HSTS/HTTPS-only cookies** attributes are ignored by the jar (it stores by name/value/expiry).
- **Iframe sandboxing** applied by the integrating page (e.g. `sandbox` without `allow-same-origin`) will
  break many proxied sites. Do not add `sandbox` unless you know the destination tolerates it.
- **`document.write`, `location` assignment and history APIs** are not intercepted; full-page
  navigation triggered that way may leave the proxy.

---

## 9. Local development

```bash
npm install
npm start            # http://localhost:3000
npm test             # 30 tests: rewriting, SSRF, cookies, live server integration
```

`npm test` starts the server on a random port and exercises the real HTTP surface, including a live
request to `https://example.com` (skipped automatically if the network is unavailable).

---

## 10. Project structure

```
.
├── package.json           # scripts: start, test
├── package-lock.json
├── render.yaml            # Render Blueprint (free plan, npm install / npm start)
├── README.md
├── .gitignore
├── src
│   ├── server.js          # Express app, routes, lifecycle
│   ├── config.js          # env-driven configuration
│   ├── client
│   │   └── runtime.js     # injected browser shim
│   ├── middleware
│   │   └── limits.js      # rate limit + concurrency guard
│   ├── proxy
│   │   ├── proxyHandler.js# fetch, redirects, streaming, errors
│   │   ├── headers.js     # request/response header policy
│   │   └── cookieJar.js   # bounded per-origin cookie store
│   ├── rewrite
│   │   ├── html.js        # tag/attribute rewriter
│   │   ├── css.js         # url()/@import rewriter
│   │   └── url.js         # proxy URL helpers
│   └── security
│       └── ssrf.js        # IP/DNS validation and safe lookup
└── test
    ├── rewrite.test.js
    ├── security.test.js
    └── server.test.js
```

---

## 11. Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| First load takes ~45s | Free instance cold start. Reload once it is awake. |
| `Proxy URL not configured` in the demo page | Replace `https://YOUR-PROXY.onrender.com` with your Render URL in `index.html`. |
| Blank iframe | Destination refuses framing or fails through a proxy; try another site. Check `/proxy?url=…` directly in a tab to see the error. |
| `PRIVATE_ADDRESS` | The destination resolves to a private/reserved IP (or its DNS wildcard does). By design. |
| Page loads unstyled | A stylesheet is served with an unusual content type or loaded from a non-http scheme; check the network tab. |
| 429 / 503 | Rate limit or concurrency cap. Wait a few seconds; raise `RATE_LIMIT_MAX` if you control the traffic. |
