// GET /api/stations: every active water station, for the map and the list.
import { Hono } from "hono";
import type { Pool, RowDataPacket } from "mysql2/promise";
import type { AppEnv } from "../http.ts";
import * as sql from "../queries.ts";

export type StationSummary = {
  id: number;
  name: string;
  lat: number;
  lng: number;
  bottleFiller: boolean;
  fountain: boolean;
  seasonal: boolean;
};

export function stationRoutes({ db }: { db: Pool }) {
  const app = new Hono<AppEnv>();

  app.get("/", async (c) => {
    const [rows] = await db.query<RowDataPacket[]>(sql.LIST_STATIONS);
    const stations: StationSummary[] = rows.map((row) => ({
      id: row.location_id,
      name: row.name ?? "Water station", // name is optional in the schema
      lat: row.lat,
      lng: row.lng,
      bottleFiller: row.bottle_filler === 1,
      fountain: row.fountain === 1,
      seasonal: row.seasonal === 1,
    }));
    return c.json({ stations });
  });

  return app;
}
