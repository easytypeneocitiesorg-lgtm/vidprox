/**
 * Scramjet web proxy — Render-ready entry point.
 *
 * Architecture (all handled by @mercuryworkshop/proxy-bootstrap):
 *   proxied frame -> service worker (/sw.js) -> controller in the top page
 *     -> libcurl transport (wasm) -> Wisp tunnel (/wisp/, this server) -> real site
 *
 * This process only has to:
 *   1. hand Scramjet's own routes (service worker, bundles, wasm, Wisp) to the
 *      bootstrap handlers,
 *   2. serve the landing page,
 *   3. answer the Render health check,
 *   4. forward WebSocket upgrades for the Wisp tunnel.
 */

import http from "node:http";
import express from "express";
import { bootstrap } from "@mercuryworkshop/proxy-bootstrap";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";

// Scramjet's route handlers. This may download pinned client bundles on the very
// first start; run `npm run prefetch` during the build to avoid paying that cost
// on the first (cold) request.
const { routeRequest, routeUpgrade } = await bootstrap();

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);

// Health check first so it never depends on anything else.
app.get("/healthz", (_req, res) => {
  res.status(200).json({ ok: true, service: "scramjet-proxy", uptime: process.uptime() });
});

// Scramjet owns /sw.js, /bootstrap-init.js, /controller/*, /scram/*, /clients/*
// and the /wisp/ websocket endpoint. Hand those over before anything else.
app.use((req, res, next) => {
  let handled = false;
  try {
    handled = routeRequest(req, res) === true;
  } catch (err) {
    console.error("[scramjet] routeRequest failed:", err && err.message);
    return next(err);
  }
  if (handled) return;
  next();
});

// Landing page and its assets.
app.use(
  express.static(path.join(__dirname, "public"), {
    index: "index.html",
    maxAge: "1h",
    setHeaders(res, filePath) {
      if (filePath.endsWith("index.html")) res.setHeader("cache-control", "no-cache");
    },
  })
);

app.use((_req, res) => {
  res.status(404).type("text/plain").send("Not found");
});

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  console.error("[server] unhandled error:", err && (err.stack || err.message));
  if (res.headersSent) return;
  res.status(500).type("text/plain").send("Internal server error");
});

const server = http.createServer(app);

// Wisp tunnels ride on WebSockets.
server.on("upgrade", (req, socket, head) => {
  let handled = false;
  try {
    handled = routeUpgrade(req, socket, head) === true;
  } catch (err) {
    console.error("[scramjet] routeUpgrade failed:", err && err.message);
  }
  if (handled) return;
  socket.destroy();
});

// Streaming responses and long-lived tunnels: keep sockets alive well past the
// Node defaults, but still bound the header phase so a stuck client cannot pin a
// connection forever.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;
server.requestTimeout = 0; // proxied downloads/uploads can be long; Wisp handles its own limits

server.listen(PORT, HOST, () => {
  console.log(`scramjet-proxy listening on http://${HOST}:${PORT}`);
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    console.log(`received ${signal}, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}
