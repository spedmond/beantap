// GET /api/stats: refill access across Boston, for the Stats page. Station counts per neighborhood
// against the City's population figures, what the stations have, and recent broken reports.
import { Hono } from "hono";
import type { Pool, RowDataPacket } from "mysql2/promise";
import type { AppEnv } from "../http.ts";
import * as sql from "../queries.ts";

export type NeighborhoodStats = {
  name: string;
  /** Null for the neighborhoods the City folds into their neighbors' figures. */
  population: number | null;
  stations: number;
  bottleFillers: number;
  /** Stations per 10,000 residents; null without a population. */
  perTenThousand: number | null;
  /** Null without a population or without a station. */
  residentsPerStation: number | null;
};

export type Stats = {
  stations: { total: number; bottleFillers: number; fountains: number; both: number; seasonal: number; outsideNeighborhoods: number };
  /** Residents of the neighborhoods with a population figure, and the year of those figures. */
  population: { total: number; year: number | null };
  /** Stations per 10,000 residents, citywide. */
  perTenThousand: number | null;
  neighborhoods: NeighborhoodStats[];
  brokenReports: { id: number; name: string; reports: number; lastReported: string }[];
};

export function statsRoutes({ db }: { db: Pool }) {
  const app = new Hono<AppEnv>();

  app.get("/", async (c) => {
    const [[totals]] = await db.query<RowDataPacket[]>(sql.STATION_TOTALS);
    const [rows] = await db.query<RowDataPacket[]>(sql.STATIONS_BY_NEIGHBORHOOD);
    const [broken] = await db.query<RowDataPacket[]>(sql.MOST_REPORTED_BROKEN);

    const neighborhoods: NeighborhoodStats[] = rows.map((row) => ({
      name: row.name,
      population: row.population,
      stations: Number(row.stations),
      bottleFillers: Number(row.bottle_fillers),
      perTenThousand: row.per_10k === null ? null : Number(row.per_10k),
      residentsPerStation: row.residents_per_station === null ? null : Number(row.residents_per_station),
    }));
    const population = neighborhoods.reduce((sum, n) => sum + (n.population ?? 0), 0);
    const years = rows.map((row) => row.population_year).filter((year): year is number => year !== null);
    const stats: Stats = {
      stations: {
        total: Number(totals.stations),
        bottleFillers: Number(totals.bottle_fillers),
        fountains: Number(totals.fountains),
        both: Number(totals.both_kinds),
        seasonal: Number(totals.seasonal),
        outsideNeighborhoods: Number(totals.outside),
      },
      population: { total: population, year: years.length ? Math.max(...years) : null },
      perTenThousand: population ? Math.round((Number(totals.stations) * 10000 * 100) / population) / 100 : null,
      neighborhoods,
      brokenReports: broken.map((row) => ({ id: row.location_id, name: row.name, reports: Number(row.reports), lastReported: row.last_reported })),
    };
    return c.json(stats);
  });

  return app;
}
