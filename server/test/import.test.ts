// The importers (stations, places, neighborhoods, hours) and the map's data routes against a real MySQL. Skipped unless TEST_DATABASE_URL is set.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { createApp } from "../src/app.ts";
import { assignNeighborhoods, importNeighborhoods, type Neighborhood } from "../src/neighborhoods.ts";
import { syncOpeningHours } from "../src/openingHours.ts";
import { importPlaces } from "../src/placeImport.ts";
import type { PlaceSummary } from "../src/routes/places.ts";
import type { SearchHit } from "../src/routes/search.ts";
import type { Place, Station } from "../src/osm.ts";
import type { StationSummary } from "../src/routes/stations.ts";
import { readColumns } from "../src/schema.ts";
import { importStations, textLimits } from "../src/stationImport.ts";
import { cookieFrom, ORIGIN, postJson, resetTestDatabase, TEST_DATABASE_URL, testConfig } from "./helpers.ts";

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
      name: "Bottle filler at Jamaica Pond", lat: 42.3163, lng: -71.1213, bottleFiller: true, fountain: true, seasonal: true, status: null,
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

const place = (osmId: number, overrides: Partial<Place> = {}): Place => ({
  osmType: "node",
  osmId,
  name: `Cafe ${osmId}`,
  lat: 42.36 + (osmId % 100) / 10_000,
  lng: -71.06 + (osmId % 100) / 10_000,
  address: null,
  ...overrides,
});

describe("place import", { skip }, () => {
  let pool: Pool;
  let db: PoolConnection;
  const rows = async (sql: string) => (await db.query<RowDataPacket[]>(sql))[0];
  const count = async (sql: string) => Number((await rows(sql))[0].n);

  const fountain = station(17_000_000_000, { name: "Corner Cafe" });
  // Ten places, plus the fountain's own OSM node (a cafe that offers refills is both).
  const places = Array.from({ length: 10 }, (_, i) => place(18_000_000_000 + i));
  const withFountain = [...places, place(fountain.osmId, { name: "Corner Cafe", lat: fountain.lat, lng: fountain.lng })];

  before(async () => {
    pool = await resetTestDatabase("station-tables.sql");
    db = await pool.getConnection();
    await importStations(db, [fountain]);
  });
  after(async () => {
    db?.release();
    await pool?.end();
  });

  it("adds places as locations without a water station, and leaves stations to import:osm", async () => {
    assert.deepEqual(await importPlaces(db, withFountain), { added: 10, changed: 0, unchanged: 0, deactivated: 0, stations: 1 });
    assert.equal(await count("SELECT COUNT(*) AS n FROM location l WHERE NOT EXISTS (SELECT 1 FROM water_station w WHERE w.location_id = l.location_id)"), 10);
    assert.deepEqual(await importPlaces(db, withFountain), { added: 0, changed: 0, unchanged: 10, deactivated: 0, stations: 1 });
  });

  it("updates places that changed and deactivates ones that left OSM, never stations", async () => {
    const renamed = [{ ...places[0], name: "Renamed Cafe" }, ...places.slice(1, 9)]; // places[9] is gone, and so is the fountain
    assert.deepEqual(await importPlaces(db, renamed), { added: 0, changed: 1, unchanged: 8, deactivated: 1, stations: 0 });
    assert.equal(await count(`SELECT COUNT(*) AS n FROM location WHERE osm_id = ${places[9].osmId} AND NOT is_active`), 1);
    assert.equal(await count(`SELECT COUNT(*) AS n FROM location WHERE osm_id = ${fountain.osmId} AND is_active`), 1);
  });

  it("refuses a download that looks cut off", async () => {
    await assert.rejects(importPlaces(db, places.slice(0, 3)), /incomplete download/);
  });

  it("lets import:osm add stations without switching off places or approved suggestions", async () => {
    // A moderator approved places[1] as a station; OSM doesn't list it as one.
    const [[{ location_id: approvedId }]] = await db.query<RowDataPacket[]>(`SELECT location_id FROM location WHERE osm_id = ${places[1].osmId}`);
    await db.query("INSERT INTO water_station (location_id, bottle_filler, fountain, seasonal) VALUES (?, TRUE, FALSE, FALSE)", [approvedId]);
    await db.query("INSERT INTO submission (submitter_id, coords, status, location_id, reviewed_at) SELECT 1, coords, 'approved', location_id, NOW() FROM location WHERE location_id = ?", [approvedId]);
    // OSM now also tags places[2] as a refill spot.
    const promoted = station(places[2].osmId, { name: places[2].name, lat: places[2].lat, lng: places[2].lng, bottleFiller: true });
    assert.deepEqual(await importStations(db, [fountain, promoted]), { added: 0, changed: 1, unchanged: 1, deactivated: 0 });
    assert.equal(await count(`SELECT COUNT(*) AS n FROM location WHERE osm_id = ${places[2].osmId}`), 1);
    assert.equal(await count("SELECT COUNT(*) AS n FROM water_station"), 3);
    assert.equal(await count("SELECT COUNT(*) AS n FROM location WHERE is_active"), 10); // 9 places + the fountain; places[9] stays off
  });
});

describe("places on the map and suggestions", { skip }, () => {
  let pool: Pool;
  let db: PoolConnection;
  let app: ReturnType<typeof createApp>;
  const rows = async (sql: string) => (await db.query<RowDataPacket[]>(sql))[0];
  const near = "bbox=-71.07,42.355,-71.05,42.365"; // a few blocks around Government Center
  const get = (query: string) => app.request(`${ORIGIN}/api/places?${query}`);
  const suggest = (id: number, body: object, cookie?: string) =>
    postJson(app, `/api/places/${id}/suggestions`, body, cookie ? { cookie } : {});
  let cafe: number;
  let fountainId: number;
  let cookie: string;

  before(async () => {
    pool = await resetTestDatabase("auth-tables.sql", "station-tables.sql");
    db = await pool.getConnection();
    app = createApp({ db: pool, config: testConfig });
    await importStations(db, [station(19_000_000_001, { lat: 42.3601, lng: -71.0589 })]);
    await importPlaces(db, [
      place(19_000_000_002, { name: "Bean There", lat: 42.3605, lng: -71.059, address: "1 City Hall Sq" }),
      place(19_000_000_003, { name: "Far Library", lat: 42.35, lng: -71.07 }),
    ]);
    const id = async (osmId: number) => (await rows(`SELECT location_id FROM location WHERE osm_id = ${osmId}`))[0].location_id;
    cafe = await id(19_000_000_002);
    fountainId = await id(19_000_000_001);
    const signup = await postJson(app, "/api/auth/signup", { username: "suggester", email: "s@example.com", password: "long enough pw" });
    cookie = cookieFrom(signup);
  });
  after(async () => {
    db?.release();
    await pool?.end();
  });

  it("lists the places in view that aren't refill stations", async () => {
    const res = await get(near);
    assert.equal(res.status, 200);
    const { places: found } = (await res.json()) as { places: PlaceSummary[] };
    assert.deepEqual(found, [{ id: cafe, name: "Bean There", lat: 42.3605, lng: -71.059, address: "1 City Hall Sq", suggested: false }]);
  });

  it("rejects a missing, inside-out or too-wide box", async () => {
    for (const query of ["", "bbox=1,2,3", "bbox=-71.05,42.355,-71.07,42.365", "bbox=-71.5,42.2,-70.9,42.4", "bbox=a,b,c,d"]) {
      assert.equal((await get(query)).status, 400, query);
    }
  });

  it("needs a signed-in user to suggest a place", async () => {
    assert.equal((await suggest(cafe, {})).status, 401);
  });

  it("records a suggestion as a pending submission for that place", async () => {
    const res = await suggest(cafe, { kind: "Bottle filler", notes: " Bottle filler by the door " }, cookie);
    assert.equal(res.status, 201);
    const [row] = await rows(`
      SELECT s.status, s.notes, s.location_id, u.username, ST_Latitude(s.coords) AS lat
        FROM submission s JOIN user u ON u.user_id = s.submitter_id`);
    assert.deepEqual({ ...row }, { status: "pending", notes: "Bottle filler by the door", location_id: cafe, username: "suggester", lat: 42.3605 });
    const { places: found } = (await (await get(near)).json()) as { places: PlaceSummary[] };
    assert.equal(found[0].suggested, true);
  });

  it("gets walking directions to a location, without letting the key route anywhere", async () => {
    const calls: { url: string; body: { coordinates: number[][] } }[] = [];
    const fakeOrs: typeof fetch = async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return Response.json({ features: [{ geometry: { type: "LineString", coordinates: [[-71.0892, 42.3398], [-71.059, 42.3605]] },
        properties: { summary: { distance: 3100, duration: 2200 }, segments: [{ steps: [{ instruction: "Head north", distance: 3100 }] }] } }] });
    };
    const withKey = createApp({ db: pool, config: { ...testConfig, orsApiKey: "test-key" }, fetch: fakeOrs });
    const directions = (query: string) => withKey.request(`${ORIGIN}/api/directions?${query}`);

    const res = await directions(`from=42.3398,-71.0892&to=${cafe}`);
    assert.equal(res.status, 200);
    const { route } = (await res.json()) as { route: { distance: number; steps: unknown[] } };
    assert.equal(route.distance, 3100);
    assert.equal(route.steps.length, 1);
    assert.match(calls[0].url, /^https:\/\/api\.heigit\.org\/openrouteservice\/v2\/directions\/foot-walking/);
    assert.deepEqual(calls[0].body.coordinates, [[-71.0892, 42.3398], [-71.059, 42.3605]]); // to the cafe's own position

    assert.equal((await directions("from=40.71,-74.0&to=" + cafe)).status, 400); // starts in New York
    assert.equal((await directions("from=42.3398,-71.0892&to=999999")).status, 404); // not one of our places
    assert.equal((await directions("from=nowhere&to=1")).status, 400);
    assert.equal(calls.length, 1);
  });

  it("searches places and stations by name or address, best match first", async () => {
    const search = async (query: string) =>
      ((await (await app.request(`${ORIGIN}/api/search?${query}`)).json()) as { results: SearchHit[] }).results;
    assert.deepEqual((await search("q=bean")).map((hit) => hit.id), [cafe]);
    assert.deepEqual((await search("q=CITY%20HALL")).map((hit) => hit.name), ["Bean There"]); // its address
    assert.deepEqual((await search("q=fountain%2019")).map((hit) => [hit.id, hit.isStation]), [[fountainId, true]]);
    assert.deepEqual(await search("q=ere"), []); // words match from their start
    assert.deepEqual(await search("q=%25"), []); // % is a character, not a wildcard
    assert.deepEqual(await search("q=b"), []); // too short to search
    assert.deepEqual((await search("q=far%20lib&lat=42.36&lng=-71.06")).map((hit) => hit.name), ["Far Library"]); // every word
  });

  it("finds the stations within a radius of a point, nearest first", async () => {
    const near = (query: string) => app.request(`${ORIGIN}/api/stations/near?${query}`);
    const res = await near("lat=42.3605&lng=-71.059&radius=100"); // at Bean There
    assert.equal(res.status, 200);
    const { stations } = (await res.json()) as { stations: (StationSummary & { meters: number })[] };
    assert.deepEqual(stations.map((s) => s.id), [fountainId]);
    assert.ok(stations[0].meters > 40 && stations[0].meters < 50, `about 45 m, got ${stations[0].meters}`);
    assert.deepEqual(((await (await near("lat=42.35&lng=-71.07&radius=500")).json()) as { stations: unknown[] }).stations, []);
    for (const query of ["lat=42.36&lng=-71.06&radius=10", "lat=42.36&lng=-71.06&radius=5000", "lat=40.71&lng=-74&radius=500", "lat=x&lng=y&radius=100", "lat=42.36&lng=-71.06&radius=99.5"]) {
      assert.equal((await near(query)).status, 400, query);
    }
  });

  it("takes one suggestion per place, and none for stations or unknown places", async () => {
    assert.equal((await suggest(cafe, { kind: "Bottle filler" }, cookie)).status, 409);
    assert.equal((await suggest(fountainId, { kind: "Bottle filler" }, cookie)).status, 409);
    assert.equal((await suggest(999_999, { kind: "Bottle filler" }, cookie)).status, 404);
    assert.equal((await suggest(cafe, { kind: "Bottle filler", notes: "x".repeat(501) }, cookie)).status, 400);
  });
});
