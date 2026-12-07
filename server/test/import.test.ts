// The OSM, neighborhood and opening hours importers against a real MySQL. Skipped unless TEST_DATABASE_URL is set.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { createApp } from "../src/app.ts";
import { assignNeighborhoods, importNeighborhoods, type Neighborhood } from "../src/neighborhoods.ts";
import { syncOpeningHours } from "../src/openingHours.ts";
import type { Station } from "../src/osm.ts";
import type { StationSummary } from "../src/routes/stations.ts";
import { readColumns } from "../src/schema.ts";
import { importStations, textLimits } from "../src/stationImport.ts";
import { ORIGIN, resetTestDatabase, TEST_DATABASE_URL, testConfig } from "./helpers.ts";

const skip = TEST_DATABASE_URL ? false : "set TEST_DATABASE_URL to run the database tests";

const station = (osmId: number, overrides: Partial<Station> = {}): Station => ({
  osmType: "node",
  osmId,
  name: `Drinking fountain ${osmId}`,
  lat: 42.3 + (osmId % 100) / 1000,
  lng: -71.1 + (osmId % 100) / 1000,
  address: null,
  openingHours: null,
  bottleFiller: false,
  fountain: true,
  seasonal: false,
  ...overrides,
});

// Ten stations; OSM ids above 2^31 like real ones (BIGINT).
const base = Array.from({ length: 10 }, (_, i) => station(14_000_000_000 + i));
base[0] = { ...base[0], name: "Bottle filler at Jamaica Pond", lat: 42.3163, lng: -71.1213, bottleFiller: true, seasonal: true, address: "1 Pond St" };

describe("OSM import", { skip }, () => {
  let pool: Pool;
  let db: PoolConnection;
  const rows = async (sql: string) => (await db.query<RowDataPacket[]>(sql))[0];
  const activeCount = async () => Number((await rows("SELECT COUNT(*) AS n FROM location WHERE is_active"))[0].n);

  before(async () => {
    pool = await resetTestDatabase("station-tables.sql");
    db = await pool.getConnection();
  });
  after(async () => {
    db?.release();
    await pool?.end();
  });

  it("adds stations with coordinates in the right order, flags and a UTC creation time", async () => {
    const result = await importStations(db, base, { now: new Date("2030-01-31T12:00:00.789Z") });
    assert.deepEqual(result, { added: 10, changed: 0, unchanged: 0, deactivated: 0 });

    const [row] = await rows(`
      SELECT l.osm_type, l.osm_id, l.name, l.address, l.source, l.is_active,
             ST_Latitude(l.coords) AS lat, ST_Longitude(l.coords) AS lng, ST_SRID(l.coords) AS srid,
             DATE_FORMAT(l.created_at, '%Y-%m-%d %H:%i:%s') AS created,
             w.bottle_filler, w.fountain, w.seasonal
        FROM location l JOIN water_station w USING (location_id)
       ORDER BY l.osm_id LIMIT 1`);
    assert.deepEqual({ ...row }, {
      osm_type: "node", osm_id: 14_000_000_000, name: "Bottle filler at Jamaica Pond", address: "1 Pond St",
      source: "osm", is_active: 1, lat: 42.3163, lng: -71.1213, srid: 4326, created: "2030-01-31 12:00:00",
      bottle_filler: 1, fountain: 1, seasonal: 1,
    });
  });

  it("changes nothing when run again with the same data", async () => {
    assert.deepEqual(await importStations(db, base), { added: 0, changed: 0, unchanged: 10, deactivated: 0 });
    assert.equal(Number((await rows("SELECT COUNT(*) AS n FROM location"))[0].n), 10);
  });

  it("updates names, positions and flags that changed in OSM", async () => {
    base[1] = { ...base[1], name: "Drinking fountain at Boston Common", lat: 42.355 };
    base[2] = { ...base[2], bottleFiller: true };
    assert.deepEqual(await importStations(db, base), { added: 0, changed: 2, unchanged: 8, deactivated: 0 });
    const [moved] = await rows(`SELECT name, ST_Latitude(coords) AS lat FROM location WHERE osm_id = ${base[1].osmId}`);
    assert.deepEqual({ ...moved }, { name: "Drinking fountain at Boston Common", lat: 42.355 });
  });

  it("marks stations that left OSM inactive instead of deleting them", async () => {
    assert.deepEqual(await importStations(db, base.slice(0, 9)), { added: 0, changed: 0, unchanged: 9, deactivated: 1 });
    const [gone] = await rows(`SELECT is_active FROM location WHERE osm_id = ${base[9].osmId}`);
    assert.equal(gone.is_active, 0);
  });

  it("never turns a location back on (it may have been turned off by missing reports)", async () => {
    assert.deepEqual(await importStations(db, base), { added: 0, changed: 0, unchanged: 10, deactivated: 0 });
    assert.equal(await activeCount(), 9);
  });

  it("leaves user-submitted locations alone", async () => {
    await db.query(`INSERT INTO location (name, coords, source, is_active, created_at)
                    VALUES ('Submitted by a user', ST_GeomFromGeoJSON('{"type":"Point","coordinates":[-71.06,42.36]}'), 'user_submission', TRUE, NOW())`);
    assert.equal((await importStations(db, base.slice(0, 9))).deactivated, 0);
    const [submitted] = await rows("SELECT is_active FROM location WHERE source = 'user_submission'");
    assert.equal(submitted.is_active, 1);
  });

  it("refuses a download that looks cut off and changes nothing", async () => {
    const before = await rows("SELECT location_id, name, is_active FROM location ORDER BY location_id");
    await assert.rejects(
      importStations(db, [...base.slice(0, 3), station(999, { name: "New" })]),
      /Only 4 stations came in, but 9 are active.*nothing was changed/,
    );
    assert.deepEqual(await rows("SELECT location_id, name, is_active FROM location ORDER BY location_id"), before);
    await assert.rejects(importStations(db, []), /Only 0 stations/);
  });

  it("rolls back everything if one row fails", async () => {
    const before = await rows("SELECT COUNT(*) AS n FROM location");
    const broken = station(1000, { lat: 95 }); // MySQL rejects a latitude past the pole
    await assert.rejects(importStations(db, [...base, station(1001), broken]));
    assert.deepEqual(await rows("SELECT COUNT(*) AS n FROM location"), before);
  });

  it("cuts long text to the column's size from the team's DDL", async () => {
    const limits = textLimits(await readColumns(db));
    assert.equal(limits.name, 40); // the stand-in's VARCHAR(40)
    const long = station(2000, { name: "Bottle filler at Boston Scores Field at Salesian Heights" });
    await importStations(db, [...base, long], { limits });
    const [row] = await rows(`SELECT name FROM location WHERE osm_id = 2000`);
    assert.equal(row.name, long.name.slice(0, 40));
  });

  it("serves the active stations at /api/stations for the map", async () => {
    const res = await createApp({ db: pool, config: testConfig }).request(`${ORIGIN}/api/stations`);
    assert.equal(res.status, 200);
    const { stations } = (await res.json()) as { stations: StationSummary[] };
    // 9 active of the 10 imported, plus the long-named one; the user submission has no
    // water_station row, and the station that left OSM is inactive.
    assert.equal(stations.length, 10);
    assert.ok(!stations.some((s) => s.name === base[9].name));
    const { id, ...pond } = stations.find((s) => s.name === "Bottle filler at Jamaica Pond")!;
    assert.equal(typeof id, "number");
    assert.deepEqual(pond, {
      name: "Bottle filler at Jamaica Pond", lat: 42.3163, lng: -71.1213, bottleFiller: true, fountain: true, seasonal: true,
    });
  });
});

// A rectangle as a one-polygon GeoJSON MultiPolygon (longitude first, counterclockwise).
const box = (west: number, south: number, east: number, north: number): Neighborhood["boundary"] => ({
  type: "MultiPolygon",
  coordinates: [[[[west, south], [east, south], [east, north], [west, north], [west, south]]]],
});

describe("neighborhood import", { skip }, () => {
  let pool: Pool;
  let db: PoolConnection;
  const rows = async (sql: string) => (await db.query<RowDataPacket[]>(sql))[0];
  const idOf = async (name: string) => (await rows(`SELECT neighborhood_id FROM neighborhood WHERE name = '${name}'`))[0].neighborhood_id;

  // Its own copy of the ten stations, since the OSM tests above move some of base's.
  const stations = Array.from({ length: 10 }, (_, i) => station(15_000_000_000 + i));
  stations[0] = { ...stations[0], name: "Bottle filler at Jamaica Pond", lat: 42.3163, lng: -71.1213 };
  // The Jamaica Pond station is in the first; stations 1-5 are in the second, 6-9 in neither.
  const pond: Neighborhood = { name: "Jamaica Plain", population: 41_012, populationYear: 2020, boundary: box(-71.13, 42.31, -71.11, 42.32) };
  const east: Neighborhood = { name: "Eastside", population: null, populationYear: null, boundary: box(-71.0995, 42.3, -71.0945, 42.31) };

  before(async () => {
    pool = await resetTestDatabase("station-tables.sql");
    db = await pool.getConnection();
    await importStations(db, stations);
  });
  after(async () => {
    db?.release();
    await pool?.end();
  });

  it("adds neighborhoods with their outline and population", async () => {
    assert.deepEqual(await importNeighborhoods(db, [pond, east]), { added: 2, changed: 0, unchanged: 0 });
    const [row] = await rows(`
      SELECT name, population, population_year, ST_SRID(boundary) AS srid,
             ST_Contains(boundary, ST_GeomFromText('POINT(42.3163 -71.1213)', 4326)) AS has_pond
        FROM neighborhood WHERE name = 'Jamaica Plain'`);
    assert.deepEqual({ ...row }, { name: "Jamaica Plain", population: 41_012, population_year: 2020, srid: 4326, has_pond: 1 });
  });

  it("changes nothing when run again with the same data", async () => {
    assert.deepEqual(await importNeighborhoods(db, [pond, east]), { added: 0, changed: 0, unchanged: 2 });
  });

  it("puts each location in the neighborhood its point is in", async () => {
    assert.deepEqual(await assignNeighborhoods(db), { inNeighborhood: 6, outside: 4, changed: 6 });
    const [row] = await rows("SELECT neighborhood_id FROM location WHERE name = 'Bottle filler at Jamaica Pond'");
    assert.equal(row.neighborhood_id, await idOf("Jamaica Plain"));
    assert.deepEqual(await assignNeighborhoods(db), { inNeighborhood: 6, outside: 4, changed: 0 });
  });

  it("updates a changed outline or population in place and moves locations with it", async () => {
    const id = await idOf("Eastside");
    // Now only stations 1 and 2 are inside.
    const smaller = { ...east, population: 900, populationYear: 2020, boundary: box(-71.0995, 42.3, -71.0975, 42.31) };
    assert.deepEqual(await importNeighborhoods(db, [pond, smaller]), { added: 0, changed: 1, unchanged: 1 });
    assert.equal(await idOf("Eastside"), id);
    assert.equal((await rows("SELECT population FROM neighborhood WHERE name = 'Eastside'"))[0].population, 900);
    assert.deepEqual(await assignNeighborhoods(db), { inNeighborhood: 3, outside: 7, changed: 3 });
  });
});

describe("opening hours sync", { skip }, () => {
  let pool: Pool;
  let db: PoolConnection;
  const rows = async (sql: string) => (await db.query<RowDataPacket[]>(sql))[0];
  const hoursOf = async (osmId: number) =>
    (await rows(`
      SELECT h.day_of_week AS day, h.open_time AS open, h.close_time AS close, h.is_24h
        FROM opening_hours h JOIN location l USING (location_id)
       WHERE l.osm_id = ${osmId} ORDER BY h.day_of_week`)).map((r) => ({ ...r }));

  const weekdays = station(16_000_000_001, { openingHours: "Mo-Fr 08:00-17:00" });
  const sunset = station(16_000_000_002, { openingHours: "sunrise-sunset" });
  const always = station(16_000_000_003);

  before(async () => {
    pool = await resetTestDatabase("station-tables.sql");
    db = await pool.getConnection();
    await importStations(db, [weekdays, sunset, always]);
  });
  after(async () => {
    db?.release();
    await pool?.end();
  });

  it("writes a row per open day for hours that fit the table, and none for the rest", async () => {
    assert.deepEqual(await syncOpeningHours(db), { parsed: 1, unparsed: 1, changed: 1 });
    assert.deepEqual(await hoursOf(weekdays.osmId), [2, 3, 4, 5, 6].map((day) => ({ day, open: "08:00:00", close: "17:00:00", is_24h: 0 })));
    assert.deepEqual(await hoursOf(sunset.osmId), []);
    assert.deepEqual(await syncOpeningHours(db), { parsed: 1, unparsed: 1, changed: 0 });
  });

  it("replaces the rows when the hours text changes", async () => {
    await importStations(db, [{ ...weekdays, openingHours: "24/7" }, sunset, always]);
    assert.deepEqual(await syncOpeningHours(db), { parsed: 1, unparsed: 1, changed: 1 });
    assert.deepEqual(await hoursOf(weekdays.osmId), [1, 2, 3, 4, 5, 6, 7].map((day) => ({ day, open: null, close: null, is_24h: 1 })));
  });

  it("leaves the hours of user-submitted locations alone", async () => {
    await db.query(`INSERT INTO location (name, coords, source, is_active, created_at)
                    VALUES ('Sub', ST_GeomFromText('POINT(42.35 -71.06)', 4326), 'user_submission', TRUE, NOW())`);
    await db.query("INSERT INTO opening_hours (location_id, day_of_week, open_time, close_time) VALUES (LAST_INSERT_ID(), 2, '09:00', '17:00')");
    assert.equal((await syncOpeningHours(db)).changed, 0);
    assert.equal((await rows("SELECT COUNT(*) AS n FROM opening_hours h JOIN location l USING (location_id) WHERE l.source = 'user_submission'"))[0].n, 1);
  });
});
