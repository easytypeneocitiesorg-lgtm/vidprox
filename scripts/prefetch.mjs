/**
 * Build-time warm-up.
 *
 * proxy-bootstrap downloads pinned Scramjet/controller/transport bundles from the
 * npm registry the first time it runs and caches them inside node_modules. Doing
 * that here means the deployed service starts with the files already in place
 * instead of downloading them again on the first (cold) request.
 *
 * Safe to run repeatedly: existing versions are reused.
 */
import { bootstrap } from "@mercuryworkshop/proxy-bootstrap";

const { routeRequest, routeUpgrade } = await bootstrap();

if (typeof routeRequest !== "function" || typeof routeUpgrade !== "function") {
  console.error("prefetch: bootstrap() did not return route handlers");
  process.exit(1);
}

console.log("prefetch: Scramjet client bundles are cached");
process.exit(0);
