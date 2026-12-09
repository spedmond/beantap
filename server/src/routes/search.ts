// GET /api/search?q=…&lat=…&lng=…: places and stations by name or address, for the search bar.
// GET /api/geocode?q=…&lat=…&lng=…: any street address, from HeiGIT's geocoder (needs ORS_API_KEY).
// lat and lng are the map's center, so of equally good matches the nearest come first.
import { Hono } from "hono";
import type { Pool, RowDataPacket } from "mysql2/promise";
import type { Config } from "../config.ts";
import { type AddressHit, searchAddresses } from "../geocode.ts";
import { type AppEnv, clientIp, jsonError } from "../http.ts";
import * as sql from "../queries.ts";
import type { RateLimiter } from "../rateLimit.ts";

export type SearchHit = {
  id: number;
  name: string;
  address: string | null;
  lat: number;
  lng: number;
  /** A refill station (otherwise a place, one of the map's gray dots). */
  isStation: boolean;
};

const BOSTON_COMMON = { lat: 42.355, lng: -71.0656 };
const MAX_WORDS = 5;
/** LIKE treats % and _ as wildcards; a search for "50%" means the characters. */
const escapeLike = (text: string) => text.replace(/[\\%_]/g, (c) => `\\${c}`);

const ONE_HOUR = 60 * 60;
/** Recent address lookups, so retyping a search doesn't spend the key's daily quota again. */
const CACHE_LIMIT = 500;
const CACHE_MS = 60 * 60 * 1000;

/** The map's center from the query, or Boston Common. */
function center(lat: string | undefined, lng: string | undefined) {
  const point = { lat: Number(lat), lng: Number(lng) };
  return Number.isFinite(point.lat) && Number.isFinite(point.lng) ? point : BOSTON_COMMON;
}

export function searchRoutes(deps: { db: Pool; config: Config; limiter: RateLimiter; fetch?: typeof fetch }) {
  const { db, config, limiter } = deps;
  const app = new Hono<AppEnv>();
  const cache = new Map<string, { hits: AddressHit[]; at: number }>();

  app.get("/geocode", async (c) => {
    if (!config.orsApiKey) return jsonError(c, 503, "Address search isn't set up on this server.", { reason: "not_configured" });
    const q = (c.req.query("q") ?? "").trim().replace(/\s+/g, " ").slice(0, 100);
    if (q.length < 3) return c.json({ results: [] });
    const near = center(c.req.query("lat"), c.req.query("lng"));
    // Nearby map centers share answers: two decimals is about a kilometer.
    const key = `${q.toLowerCase()}|${near.lat.toFixed(2)}|${near.lng.toFixed(2)}`;
    const cached = cache.get(key);
    if (cached && Date.now() - cached.at < CACHE_MS) return c.json({ results: cached.hits });
    if (!limiter.hit(`geocode:${clientIp(c, config.trustProxy)}`, 120, ONE_HOUR)) {
      return jsonError(c, 429, "That's a lot of address searches. Try again in a few minutes.");
    }
    const result = await searchAddresses(config.orsApiKey, q, near, deps.fetch);
    if ("error" in result) return jsonError(c, result.status, result.error);
    if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!); // the oldest
    cache.set(key, { hits: result.hits, at: Date.now() });
    return c.json({ results: result.hits });
  });

  app.get("/search", async (c) => {
    const q = (c.req.query("q") ?? "").trim().replace(/\s+/g, " ").slice(0, 100);
    const words = q.split(" ").filter(Boolean).slice(0, MAX_WORDS).map(escapeLike);
    if (q.length < 2 || words.length === 0) return c.json({ results: [] });

    const near = center(c.req.query("lat"), c.req.query("lng"));
    const point = JSON.stringify({ type: "Point", coordinates: [near.lng, near.lat] }); // GeoJSON is lng, lat

    const values = [
      ...words.flatMap((word) => [`${word}%`, `% ${word}%`, `%${word}%`]),
      q,
      `${escapeLike(q)}%`,
      point,
    ];
    const [rows] = await db.query<RowDataPacket[]>(sql.searchLocations(words.length), values);
    const results: SearchHit[] = rows.map((row) => ({
      id: row.location_id,
      name: row.name,
      address: row.address,
      lat: row.lat,
      lng: row.lng,
      isStation: Number(row.is_station) === 1,
    }));
    return c.json({ results });
  });

  return app;
}
