# Scramjet Proxy

A real reverse-proxy-style web proxy that runs on Render's free plan. It is built on
[Scramjet](https://github.com/MercuryWorkshop/scramjet), the same interception architecture used
by modern browser-based proxies: a service worker sits in front of every request from a proxied
page, HTML/CSS/JavaScript are rewritten on the fly, and the actual network traffic is tunnelled
through the server with [Wisp](https://github.com/MercuryWorkshop/wisp-js).

This is not a redirector and not a framing trick. A page loaded through the proxy keeps its own
JavaScript, its own XHR/fetch calls, its own `history` API and its own storage, because Scramjet
re-creates those APIs inside the proxied frame instead of stripping them.

---

## How it works

```
proxied iframe  ->  service worker (/sw.js)  ->  controller (top page)
      ->  libcurl transport (WebAssembly, in the browser)
      ->  Wisp tunnel (/wisp/ WebSocket, this server)
      ->  the real website
```

Two consequences matter for Render's free tier:

1. **The expensive work happens in the visitor's browser.** Scramjet's HTML/CSS/JS rewriting and
   its networking stack compile to WebAssembly and run client-side. Your Render instance only
   relays WebSocket frames. That is why 0.1 CPU is workable here when a server-side
   HTML-rewriting proxy would be crushed.
2. **No server-side session state.** Nothing about a browsing session is held in this process's
   memory beyond the live tunnel, so a Render restart or spin-down does not corrupt anything —
   the browser re-registers its service worker and reconnects.

`@mercuryworkshop/proxy-bootstrap` wires all of this up: it serves the service worker, the
controller bundles, the Scramjet core and WASM, the transport, and the Wisp endpoint, and exposes
two request handlers that this server delegates to.

## Project layout

```
scramjet-proxy/
├── server.mjs              # HTTP server: health check, Scramjet routes, static page, WS upgrades
├── public/
│   └── index.html          # address bar + proxied iframe
├── scripts/
│   └── prefetch.mjs        # build-time warm-up so the first request never downloads bundles
├── package.json
├── package-lock.json
├── render.yaml             # Render Blueprint (free plan, correct build/start commands)
├── .gitignore
└── README.md
```

## Run it locally

```bash
npm install
npm run prefetch     # optional: caches Scramjet's client bundles ahead of time
npm start
```

Then open <http://localhost:3000>. Service workers require a secure origin, and `localhost` counts
as one, so local testing works over plain HTTP. Any other host must be HTTPS.

Useful options:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on (Render sets this automatically) |
| `HOST` | `0.0.0.0` | Bind address |

To open a specific site by default, either link to `/?url=https://example.com` or change
`DEFAULT_SITE` at the top of the module script in `public/index.html`.

## Deploy to Render

**Option A — Blueprint.** Push this folder to GitHub and point Render at the repo; `render.yaml`
already contains the correct settings.

**Option B — manual web service.** Create a new Web Service with:

| Setting | Value |
| --- | --- |
| Language | Node |
| Root Directory | *(blank, or the folder containing `package.json`)* |
| Build Command | `npm install && npm run prefetch` |
| Start Command | `npm start` |
| Health Check Path | `/healthz` |
| Instance Type | Free |

No environment variables are required. The server reads `PORT`, binds `0.0.0.0`, and answers
`GET /healthz` with `{"ok":true,...}`.

Why `npm run prefetch` is in the build command: bootstrap downloads pinned Scramjet bundles from
the npm registry the first time it runs (about 11 MB, cached inside `node_modules`). Doing that at
build time means a cold start serves files that are already on disk instead of hitting the
registry while a visitor waits.

### What Render's free plan means for this app

Render's free web services get 0.1 CPU and 512 MB RAM, and they spin down after 15 minutes
without inbound traffic, taking roughly a minute to wake again
([Render docs](https://render.com/docs/free), [compute plans](https://render.com/docs/compute-plans)).
WebSocket messages from an open connection also keep a free service awake
([changelog](https://render.com/changelog/free-web-services-now-remain-active-while-receiving-websocket-messages)),
so an actively used proxy session stays up.

Practical guidance:

- **Cold start.** The first visit after a quiet period waits for the instance to boot. A free
  uptime pinger hitting `/healthz` every 10–14 minutes keeps it warm, at the cost of your 750 free
  instance hours per month.
- **Bandwidth.** All proxied traffic flows through Render, so heavy video streaming burns through
  the free bandwidth allowance quickly.
- **Memory.** 512 MB is plenty for relaying WebSocket tunnels; the memory-hungry WebAssembly runs
  in the visitor's browser.
- **No persistent disk.** Anything written at runtime disappears on spin-down. The build-time
  prefetch is part of the built image, so it survives.

## Security and acceptable use

- **Private networks are blocked.** Wisp refuses loopback and private/link-local/carrier-grade-NAT
  destinations by default, so the tunnel is not a path into internal networks or cloud metadata
  endpoints.
- **No authentication.** Anyone who knows the URL can proxy through it. Treat it as a public
  service, keep an eye on the dashboard, and add auth in front of it if that matters to you.
- **Do not use it to bypass logins, paywalls, or access controls.** The proxy fetches what a
  normal anonymous visitor would get; it does not authenticate on your behalf, and sites that
  require a session will behave exactly as they do for a logged-out visitor.
- **Licensing.** Scramjet, its controller and the bootstrap package are AGPL-3.0-only. If you run a
  modified version as a public network service, the AGPL's source-availability obligations apply.
  See [the Scramjet repository](https://github.com/MercuryWorkshop/scramjet) for details.

## Limitations — read this before expecting a site to "just work"

Browser-based proxying cannot be universal. Specific things that break, and why:

- **Sites that verify the client IP.** TikTok, Cloudflare-fronted sites, banking portals and most
  anti-bot systems look at where the traffic comes from. Render's datacenter IPs are heavily
  flagged, so a site may show a challenge, a login wall, or a blank page no matter how well the
  rewriting works. Nothing in this project changes that.
- **TikTok specifically.** Scramjet's own README lists Google, YouTube, Instagram, ChatGPT, Reddit,
  Twitter, Discord, Spotify and GeForce NOW as supported; TikTok is not on that list. It may load
  partially or not at all, and its bot detection is a bigger obstacle than the proxy layer.
- **Service-worker-hostile sites.** Sites that install their own service workers, rely on
  `SharedArrayBuffer`/cross-origin isolation, or use WebRTC/WebTransport can fail.
- **DRM video.** Widevine/PlayReady protected streams will not play; ordinary video usually will.
- **Sites that pin their own origin.** Some apps hard-code absolute URLs or check `location.origin`
  against an allowlist, and break under any origin rewrite.
- **Sites that require authenticated sessions or set `SameSite=None; Secure` cookies in unusual
  ways** may loop on login.
- **Printing, downloads and file pickers** work inconsistently inside the proxied frame.

If a page fails, the frame usually shows Scramjet's own error text (for example an
`Internal Service Worker Error` line), which is your clue about what the upstream did.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Blank page, `ServiceWorker` registration error | Page is not on HTTPS or `localhost`; service workers need a secure origin. |
| `Internal Service Worker Error: ... SSL peer certificate ...` | The tunnel reached the site but TLS verification failed — usually a network that intercepts TLS, or a site with a broken certificate. |
| `Internal Service Worker Error: ... Could not resolve host` | DNS failure upstream, or the destination does not exist. |
| Site works, then breaks after you deploy | Stale service worker. Hard-reload once, or unregister it in DevTools → Application → Service Workers. |
| Everything 404s except `/healthz` | The Scramjet routes are being shadowed — check that nothing is mounted before the bootstrap handler in `server.mjs`. |
| First visit after idle takes ~1 minute | Normal free-plan cold start. |

## Verification status

Verified in a real Chromium browser against a local instance of this exact code:

- `/`, `/healthz`, `/sw.js`, `/bootstrap-init.js`, `/controller/controller.sw.js`,
  `/scram/scramjet.js`, `/scram/scramjet.wasm` and `/clients/libcurl-client.js` all return 200 with
  the expected payloads.
- The service worker registers, intercepts a proxied request, tunnels it, rewrites the response and
  renders it inside the iframe: a full page load of `http://example.com` through the proxy
  reproduced the site's real layout and text, including its multilingual content and CSS.
- The address bar, `?url=` deep link, reload button and progress indicator work.

Not verified here, because it cannot be verified without deploying:

- **HTTPS destinations.** The machine used to build this intercepts outbound TLS with its own
  certificate authority. Scramjet's WebAssembly transport carries its own CA bundle, so it rejects
  that intercepted certificate and every `https://` upstream failed locally with
  `SSL peer certificate or SSH remote key was not OK`. That is an artifact of the build
  environment, not of the code: on Render (and in a normal browser) the same request is verified
  against the real certificate chain. The rewriting path itself is proven by the HTTP test above,
  since Scramjet rewrites both identically.
- **Render deployment behaviour** — cold-start timing, real datacenter-IP bot detection, and how
  specific sites like TikTok respond from Render's network.

## Credits

Built on [Scramjet](https://github.com/MercuryWorkshop/scramjet),
[Scramjet Controller](https://www.npmjs.com/package/@mercuryworkshop/scramjet-controller),
[libcurl transport](https://www.npmjs.com/package/@mercuryworkshop/libcurl-transport),
[Wisp](https://github.com/MercuryWorkshop/wisp-js) and
[proxy-bootstrap](https://www.npmjs.com/package/@mercuryworkshop/proxy-bootstrap), all by
MercuryWorkshop and contributors. Those packages are AGPL-3.0-only.
