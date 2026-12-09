// The Stats page's numbers, against a real MySQL. Skipped unless TEST_DATABASE_URL is set.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { createApp } from "../src/app.ts";
import { assignNeighborhoods, importNeighborhoods, type MultiPolygon, type Neighborhood } from "../src/neighborhoods.ts";
import type { Station } from "../src/osm.ts";
import { importPlaces } from "../src/placeImport.ts";
import type { Stats } from "../src/routes/stats.ts";
import { importStations } from "../src/stationImport.ts";
import { ORIGIN, resetTestDatabase, TEST_DATABASE_URL, testConfig } from "./helpers.ts";

const skip = TEST_DATABASE_URL ? false : "set TEST_DATABASE_URL to run the database tests";

const box = (west: number, south: number, east: number, north: number): MultiPolygon => ({
  type: "MultiPolygon",
  coordinates: [[[[west, south], [east, south], [east, north], [west, north], [west, south]]]],
});
const station = (osmId: number, lat: number, lng: number, overrides: Partial<Station> = {}): Station => ({
  osmType: "node", osmId, name: `Fountain ${osmId}`, lat, lng, address: null, openingHours: null,
  bottleFiller: false, fountain: true, seasonal: false, ...overrides,
});

describe("stats", { skip }, () => {
  let pool: Pool;
  let db: PoolConnection;
  let app: ReturnType<typeof createApp>;
  const stats = async () => (await (await app.request(`${ORIGIN}/api/stats`)).json()) as Stats;

  // Busy has 3 stations for 20,000 people; Quiet has none (and one gray-dot place) for 10,000;
  // Folded has a station but no population figure; one station is outside every neighborhood.
  const neighborhoods: Neighborhood[] = [
    { name: "Busy", population: 20_000, populationYear: 2020, boundary: box(-71.1, 42.30, -71.09, 42.31) },
    { name: "Quiet", population: 10_000, populationYear: 2020, boundary: box(-71.08, 42.30, -71.07, 42.31) },
    { name: "Folded", population: null, populationYear: null, boundary: box(-71.06, 42.30, -71.05, 42.31) },
  ];

  before(async () => {
    pool = await resetTestDatabase("station-tables.sql");
    db = await pool.getConnection();
    app = createApp({ db: pool, config: testConfig });
    await importStations(db, [
      station(30_000_000_001, 42.301, -71.099, { bottleFiller: true, seasonal: true }),
      station(30_000_000_002, 42.302, -71.098, { bottleFiller: true }),
      station(30_000_000_003, 42.303, -71.097),
      station(30_000_000_004, 42.305, -71.055),
      station(30_000_000_005, 42.400, -71.000),
    ]);
    await importPlaces(db, [{ osmType: "node", osmId: 30_000_000_006, name: "Quiet Cafe", lat: 42.305, lng: -71.075, address: null }]);
    await importNeighborhoods(db, neighborhoods);
    await assignNeighborhoods(db);
    // Reports: two recent broken ones for the first station, an old one, and a recent "dirty" one.
    const [[first]] = await db.query<RowDataPacket[]>("SELECT location_id FROM location WHERE osm_id = 30000000001");
    const [[second]] = await db.query<RowDataPacket[]>("SELECT location_id FROM location WHERE osm_id = 30000000002");
    await db.query(
      `INSERT INTO status_report (location_id, user_id, status, reported_at) VALUES
         (?, 1, 'broken', NOW() - INTERVAL 1 DAY), (?, 2, 'broken', NOW() - INTERVAL 2 DAY),
         (?, 1, 'broken', NOW() - INTERVAL 40 DAY), (?, 1, 'dirty', NOW() - INTERVAL 1 DAY),
         (?, 3, 'broken', NOW() - INTERVAL 3 DAY)`,
      [first.location_id, first.location_id, second.location_id, second.location_id, second.location_id],
    );
  });
  after(async () => {
    db?.release();
    await pool?.end();
  });

  it("counts the stations and what they have", async () => {
    const { stations, population, perTenThousand } = await stats();
    assert.deepEqual(stations, { total: 5, bottleFillers: 2, fountains: 5, both: 2, seasonal: 1, outsideNeighborhoods: 1 });
    assert.deepEqual(population, { total: 30_000, year: 2020 });
    assert.equal(perTenThousand, 1.67); // 5 stations for 30,000 people
  });

  it("ranks neighborhoods by stations per resident, keeping ones with none and ones without a population", async () => {
    const { neighborhoods: ranked } = await stats();
    assert.deepEqual(ranked, [
      { name: "Busy", population: 20_000, stations: 3, bottleFillers: 2, perTenThousand: 1.5, residentsPerStation: 6667 },
      { name: "Quiet", population: 10_000, stations: 0, bottleFillers: 0, perTenThousand: 0, residentsPerStation: null },
      { name: "Folded", population: null, stations: 1, bottleFillers: 0, perTenThousand: null, residentsPerStation: null },
    ]);
  });

  it("lists the stations reported broken most in the last 30 days", async () => {
    const { brokenReports } = await stats();
    assert.deepEqual(brokenReports.map((r) => [r.name, r.reports]), [["Fountain 30000000001", 2], ["Fountain 30000000002", 1]]);
  });
});
