// The views and triggers in server/sql/, against a real MySQL. Skipped unless TEST_DATABASE_URL is set;
// the trigger tests also need log_bin_trust_function_creators = 1 on that server.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { createApp } from "../src/app.ts";
import { importNeighborhoods, type MultiPolygon } from "../src/neighborhoods.ts";
import type { StationSummary } from "../src/routes/stations.ts";
import { importStations } from "../src/stationImport.ts";
import { ORIGIN, resetTestDatabase, TEST_DATABASE_URL, testConfig } from "./helpers.ts";

const skip = TEST_DATABASE_URL ? false : "set TEST_DATABASE_URL to run the database tests";

const box = (west: number, south: number, east: number, north: number): MultiPolygon => ({
  type: "MultiPolygon",
  coordinates: [[[[west, south], [east, south], [east, north], [west, north], [west, south]]]],
});

describe("views and triggers", { skip }, () => {
  let pool: Pool;
  let db: PoolConnection;
  let station: number;
  let triggers = 0;
  const one = async (query: string, values: unknown[] = []) => (await db.query<RowDataPacket[]>(query, values))[0][0];
  // Checked inside each test: the triggers are only known once before() has run.
  const noTriggers = "set log_bin_trust_function_creators = 1 on the test server to test the triggers";

  before(async () => {
    pool = await resetTestDatabase("auth-tables.sql", "station-tables.sql");
    db = await pool.getConnection();
    await importStations(db, [{
      osmType: "node", osmId: 40_000_000_001, name: "Pond fountain", lat: 42.3163, lng: -71.1213,
      address: null, openingHours: null, bottleFiller: false, fountain: true, seasonal: false,
    }]);
    station = (await one("SELECT location_id FROM location WHERE osm_id = 40000000001")).location_id;
    await importNeighborhoods(db, [{ name: "Jamaica Plain", population: 41_012, populationYear: 2020, boundary: box(-71.13, 42.31, -71.11, 42.32) }]);
    triggers = Number((await one("SELECT COUNT(*) AS n FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()")).n);
  });
  after(async () => {
    db?.release();
    await pool?.end();
  });

  it("gives each station its latest status report, and the station list shows it", async () => {
    await db.query(
      `INSERT INTO status_report (location_id, user_id, status, reported_at) VALUES
         (?, 1, 'working', '2026-12-01 10:00:00'), (?, 2, 'broken', '2026-12-05 09:00:00'), (?, 3, 'dirty', '2026-12-03 12:00:00')`,
      [station, station, station],
    );
    const latest = await one("SELECT status FROM station_status WHERE location_id = ?", [station]);
    assert.equal(latest.status, "broken");
    const app = createApp({ db: pool, config: testConfig });
    const { stations } = (await (await app.request(`${ORIGIN}/api/stations`)).json()) as { stations: StationSummary[] };
    assert.equal(stations.find((s) => s.id === station)?.status, "broken");
  });

  it("records when a suggestion is decided, and won't decide it twice", async (t) => {
    if (triggers < 3) return t.skip(noTriggers);
    const [insert] = await db.query<ResultSetHeader>(
      "INSERT INTO submission (submitter_id, coords, location_id) SELECT 1, coords, location_id FROM location WHERE location_id = ?",
      [station],
    );
    await db.query("UPDATE submission SET status = 'rejected' WHERE submission_id = ?", [insert.insertId]); // no reviewed_at given
    const decided = await one("SELECT reviewed_at FROM submission WHERE submission_id = ?", [insert.insertId]);
    assert.ok(decided.reviewed_at instanceof Date);
    await assert.rejects(
      db.query("UPDATE submission SET status = 'approved' WHERE submission_id = ?", [insert.insertId]),
      /already approved or rejected/,
    );
  });

  it("puts a user-suggested spot in its neighborhood, and leaves imported places to the importers", async (t) => {
    if (triggers < 3) return t.skip(noTriggers);
    const add = async (source: string) => {
      const [insert] = await db.query<ResultSetHeader>(
        `INSERT INTO location (name, coords, source, is_active, created_at)
         VALUES ('Spot', ST_GeomFromGeoJSON('{"type":"Point","coordinates":[-71.12,42.315]}'), ?, FALSE, NOW())`,
        [source],
      );
      return (await one("SELECT neighborhood_id FROM location WHERE location_id = ?", [insert.insertId])).neighborhood_id;
    };
    const jamaicaPlain = (await one("SELECT neighborhood_id FROM neighborhood WHERE name = 'Jamaica Plain'")).neighborhood_id;
    assert.equal(await add("user_submission"), jamaicaPlain);
    assert.equal(await add("osm"), null);
  });

  it("takes a station off the map after three different people report it missing", async (t) => {
    if (triggers < 3) return t.skip(noTriggers);
    const report = (user: number) =>
      db.query("INSERT INTO status_report (location_id, user_id, status) VALUES (?, ?, 'missing')", [station, user]);
    const active = async () => Number((await one("SELECT is_active FROM location WHERE location_id = ?", [station])).is_active);
    await report(1);
    await report(1);
    await report(1); // one person three times isn't three people
    assert.equal(await active(), 1);
    await report(2);
    assert.equal(await active(), 1);
    await report(3);
    assert.equal(await active(), 0);
  });
});
