// GET /api/directions?from=lat,lng&to=<location id>: a walking route drawn on our own map.
// The destination has to be one of our locations and the start in or near Boston, so the
// OpenRouteService key can't be used as a general routing service.
import { Hono } from "hono";
import type { Pool, RowDataPacket } from "mysql2/promise";
import type { Config } from "../config.ts";
import { fetchWalkingRoute, isNearBoston } from "../directions.ts";
import { type AppEnv, clientIp, jsonError } from "../http.ts";
import type { RateLimiter } from "../rateLimit.ts";

const ONE_HOUR = 60 * 60;

export function directionsRoutes(deps: { db: Pool; config: Config; limiter: RateLimiter; fetch?: typeof fetch }) {
  const { db, config, limiter } = deps;
  const app = new Hono<AppEnv>();

  app.get("/", async (c) => {
    if (!config.orsApiKey) return jsonError(c, 503, "Directions aren't set up on this server.", { reason: "not_configured" });
    const [lat, lng] = (c.req.query("from") ?? "").split(",").map(Number);
    const to = Number(c.req.query("to"));
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isSafeInteger(to) || to <= 0) {
      return jsonError(c, 400, "Send from=lat,lng and to=<location id>.");
    }
    if (!isNearBoston(lat, lng)) return jsonError(c, 400, "Directions start in or near Boston.", { reason: "too_far" });
    if (!limiter.hit(`directions:${clientIp(c, config.trustProxy)}`, 60, ONE_HOUR)) {
      return jsonError(c, 429, "That's a lot of directions. Try again in a few minutes.");
    }

    const [[place]] = await db.query<RowDataPacket[]>(
      "SELECT ST_Latitude(coords) AS lat, ST_Longitude(coords) AS lng FROM location WHERE location_id = ? AND is_active",
      [to],
    );
    if (!place) return jsonError(c, 404, "No such place.");

    const result = await fetchWalkingRoute(config.orsApiKey, { lat, lng }, { lat: place.lat, lng: place.lng }, deps.fetch);
    if ("error" in result) return jsonError(c, result.status, result.error);
    return c.json({ route: result.route });
  });

  return app;
}
