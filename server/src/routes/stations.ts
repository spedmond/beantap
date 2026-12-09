// GET /api/stations: every active water station, for the map and the list.
// GET /api/stations/near: the ones within some meters of a point (the search bar).
import { Hono } from "hono";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { isNearBoston } from "../directions.ts";
import { type AppEnv, jsonError } from "../http.ts";
import * as sql from "../queries.ts";

export type StationSummary = {
  id: number;
  name: string;
  lat: number;
  lng: number;
  bottleFiller: boolean;
  fountain: boolean;
  seasonal: boolean;
  /** The latest status report, if anyone has sent one (only in the full list). */
  status?: "working" | "broken" | "dirty" | "missing" | null;
};

/** Radii the near search takes, in meters: a street to a few neighborhoods. */
export const MIN_RADIUS = 50;
export const MAX_RADIUS = 3000;

const toSummary = (row: RowDataPacket): StationSummary => ({
  id: row.location_id,
  name: row.name ?? "Water station", // name is optional in the schema
  lat: row.lat,
  lng: row.lng,
  bottleFiller: row.bottle_filler === 1,
  fountain: row.fountain === 1,
  seasonal: row.seasonal === 1,
});

export function stationRoutes({ db }: { db: Pool }) {
  const app = new Hono<AppEnv>();

  // GET /api/stations/near?lat=…&lng=…&radius=…: stations within radius meters, nearest first.
  app.get("/near", async (c) => {
    const lat = Number(c.req.query("lat"));
    const lng = Number(c.req.query("lng"));
    const radius = Number(c.req.query("radius"));
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isInteger(radius)) {
      return jsonError(c, 400, "Send lat, lng and radius (whole meters).");
    }
    if (radius < MIN_RADIUS || radius > MAX_RADIUS) return jsonError(c, 400, `Pick a radius from ${MIN_RADIUS} to ${MAX_RADIUS} meters.`);
    if (!isNearBoston(lat, lng)) return jsonError(c, 400, "RefillMap covers Boston. Search in or near the city.");
    const center = JSON.stringify({ type: "Point", coordinates: [lng, lat] }); // GeoJSON is lng, lat
    const [rows] = await db.query<RowDataPacket[]>(sql.STATIONS_NEAR, [center, radius]);
    const stations = rows.map((row) => ({ ...toSummary(row), meters: Math.round(row.meters) }));
    return c.json({ stations });
  });

  app.get("/", async (c) => {
    const [rows] = await db.query<RowDataPacket[]>(sql.LIST_STATIONS);
    const stations: StationSummary[] = rows.map((row) => ({ ...toSummary(row), status: row.status ?? null }));
    return c.json({ stations });
  });

  return app;
}
