// Suggesting refill stations and the moderation queue, against a real MySQL. Skipped unless TEST_DATABASE_URL is set.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { createApp } from "../src/app.ts";
import { setRole } from "../src/auth/users.ts";
import type { Place, Station } from "../src/osm.ts";
import { syncOpeningHours } from "../src/openingHours.ts";
import { importPlaces } from "../src/placeImport.ts";
import type { PlaceSummary } from "../src/routes/places.ts";
import type { StationSummary } from "../src/routes/stations.ts";
import type { PendingSubmission } from "../src/routes/submissions.ts";
import { importStations } from "../src/stationImport.ts";
import { cookieFrom, ORIGIN, postJson, resetTestDatabase, TEST_DATABASE_URL, testConfig } from "./helpers.ts";

const skip = TEST_DATABASE_URL ? false : "set TEST_DATABASE_URL to run the database tests";

const station: Station = {
  osmType: "node", osmId: 20_000_000_001, lat: 42.3601, lng: -71.0589, name: "City Hall fountain",
  address: null, openingHours: null, bottleFiller: false, fountain: true, seasonal: false,
};
const place = (osmId: number, name: string, lat: number, lng: number): Place => ({ osmType: "node", osmId, name, lat, lng, address: null });

describe("suggestions and the moderation queue", { skip }, () => {
  let pool: Pool;
  let db: PoolConnection;
  let app: ReturnType<typeof createApp>;
  let user: string;
  let admin: string;
  let cafe: number;
  let library: number;
  const rows = async (query: string) => (await db.query<RowDataPacket[]>(query))[0];
  const spot = { name: "Gym water fountain", kind: "Bottle filler", address: "360 Huntington Ave", notes: "By the lockers", lat: 42.3398, lng: -71.0892 };
  const suggestSpot = (body: object, cookie?: string) => postJson(app, "/api/submissions", body, cookie ? { cookie } : {});
  const queue = async (cookie?: string) => app.request(`${ORIGIN}/api/submissions`, { headers: cookie ? { cookie } : {} });
  const decide = (id: number, decision: "approve" | "reject", body: object, cookie: string) =>
    postJson(app, `/api/submissions/${id}/${decision}`, body, { cookie });
  const stationsNow = async () => ((await (await app.request(`${ORIGIN}/api/stations`)).json()) as { stations: StationSummary[] }).stations;
  const suggestPlace = (id: number, body: object, cookie?: string) => postJson(app, `/api/places/${id}/suggestions`, body, cookie ? { cookie } : {});
  // Sunday closed, Monday 7 AM to 9 PM, Saturday open all day.
  const someHours = [{ day: 1, kind: "closed" }, { day: 2, kind: "open", open: "07:00", close: "21:00" }, { day: 7, kind: "24h" }];

  before(async () => {
    pool = await resetTestDatabase("auth-tables.sql", "station-tables.sql");
    db = await pool.getConnection();
    app = createApp({ db: pool, config: testConfig });
    await importStations(db, [station]);
    await importPlaces(db, [place(20_000_000_002, "Bean There", 42.3605, -71.059), place(20_000_000_003, "Branch Library", 42.3497, -71.0782)]);
    const id = async (osmId: number) => (await rows(`SELECT location_id FROM location WHERE osm_id = ${osmId}`))[0].location_id;
    cafe = await id(20_000_000_002);
    library = await id(20_000_000_003);
    user = cookieFrom(await postJson(app, "/api/auth/signup", { username: "walker", email: "walker@example.com", password: "long enough pw" }));
    admin = cookieFrom(await postJson(app, "/api/auth/signup", { username: "eddie", email: "eddie@example.com", password: "long enough pw" }));
    await setRole(db, "eddie@example.com", "admin");
  });
  after(async () => {
    db?.release();
    await pool?.end();
  });

  it("needs a signed-in user to suggest a spot", async () => {
    assert.equal((await suggestSpot(spot)).status, 401);
  });

  it("saves a new spot as a hidden location with its station details, waiting for review", async () => {
    const res = await suggestSpot({ ...spot, name: "  Gym water fountain " }, user);
    assert.equal(res.status, 201);
    const { suggestion } = (await res.json()) as { suggestion: { id: number; locationId: number; status: string } };
    assert.equal(suggestion.status, "pending");
    const [row] = await rows(`
      SELECT l.name, l.address, l.source, l.is_active, w.bottle_filler, w.fountain,
             s.status, s.notes, u.username, ST_Latitude(s.coords) AS lat
        FROM submission s
        JOIN user u ON u.user_id = s.submitter_id
        JOIN location l ON l.location_id = s.location_id
        JOIN water_station w ON w.location_id = l.location_id
       WHERE s.submission_id = ${suggestion.id}`);
    assert.deepEqual({ ...row }, {
      name: "Gym water fountain", address: "360 Huntington Ave", source: "user_submission", is_active: 0,
      bottle_filler: 1, fountain: 0, status: "pending", notes: "By the lockers", username: "walker", lat: 42.3398,
    });
    assert.ok(!(await stationsNow()).some((s) => s.name === "Gym water fountain"), "not on the map until approved");
  });

  it("keeps a new spot's type and the opening hours sent with it, waiting with the suggestion", async () => {
    const res = await suggestSpot({ ...spot, name: "Pool fountain", kind: "Fountain", hours: someHours }, user);
    assert.equal(res.status, 201);
    const { suggestion } = (await res.json()) as { suggestion: { id: number; locationId: number } };
    const [row] = await rows(`SELECT station_kind FROM submission WHERE submission_id = ${suggestion.id}`);
    assert.equal(row.station_kind, "fountain");
    const hours = await rows(`SELECT day_of_week, TIME_FORMAT(open_time, '%H:%i') AS open, TIME_FORMAT(close_time, '%H:%i') AS close, is_24h
                                FROM submission_hours WHERE submission_id = ${suggestion.id} ORDER BY day_of_week`);
    assert.deepEqual(hours.map((h) => ({ ...h })), [
      { day_of_week: 1, open: "00:00", close: "00:00", is_24h: 0 },
      { day_of_week: 2, open: "07:00", close: "21:00", is_24h: 0 },
      { day_of_week: 7, open: null, close: null, is_24h: 1 },
    ]);
    assert.equal((await rows(`SELECT COUNT(*) AS n FROM opening_hours WHERE location_id = ${suggestion.locationId}`))[0].n, 0, "not in opening_hours until approved");
    await db.query(`DELETE FROM submission WHERE submission_id = ${suggestion.id}`); // its hours go with it (ON DELETE CASCADE)
    assert.equal((await rows(`SELECT COUNT(*) AS n FROM submission_hours WHERE submission_id = ${suggestion.id}`))[0].n, 0);
    await db.query(`DELETE FROM location WHERE location_id = ${suggestion.locationId}`);
  });

  it("checks the pin is in Boston and the form is filled in", async () => {
    assert.equal((await suggestSpot({ ...spot, lat: 40.7128, lng: -74.006 }, user)).status, 400); // New York
    assert.equal((await suggestSpot({ ...spot, name: " " }, user)).status, 400);
    assert.equal((await suggestSpot({ ...spot, kind: "Ice machine" }, user)).status, 400);
    assert.equal((await suggestSpot({ ...spot, notes: "x".repeat(501) }, user)).status, 400);
    assert.equal((await suggestSpot({ name: "No pin", kind: "Fountain" }, user)).status, 400);
    assert.equal((await suggestSpot({ ...spot, hours: [{ day: 2, kind: "open", open: "7am", close: "21:00" }] }, user)).status, 400);
    assert.equal((await suggestSpot({ ...spot, hours: [{ day: 2, kind: "24h" }, { day: 2, kind: "closed" }] }, user)).status, 400); // a day twice
  });

  it("needs a place suggestion to say what type of station it is", async () => {
    assert.equal((await suggestPlace(cafe, { notes: "Filler by the door" }, user)).status, 400);
    assert.equal((await suggestPlace(cafe, { kind: "Ice machine" }, user)).status, 400);
  });

  it("shows the queue, oldest first, to moderators and admins only", async () => {
    assert.equal((await suggestPlace(cafe, { kind: "Bottle filler", notes: "Filler by the door", hours: someHours }, user)).status, 201);
    assert.equal((await queue()).status, 401);
    assert.equal((await queue(user)).status, 403);
    const res = await queue(admin);
    assert.equal(res.status, 200);
    const { submissions } = (await res.json()) as { submissions: PendingSubmission[] };
    assert.deepEqual(submissions.map((s) => [s.submitter, s.place?.name, s.place?.isNew, s.kind, s.place?.kind]), [
      ["walker", "Gym water fountain", true, "Bottle filler", "Bottle filler"],
      ["walker", "Bean There", false, "Bottle filler", null], // what they said, and no station row yet
    ]);
    assert.equal(submissions[1].notes, "Filler by the door");
    assert.deepEqual(submissions[0].hours, []);
    assert.deepEqual(submissions[1].hours, [
      { day: 1, open: "00:00", close: "00:00", is24h: false },
      { day: 2, open: "07:00", close: "21:00", is24h: false },
      { day: 7, open: null, close: null, is24h: true },
    ]);
  });

  it("puts an approved spot on the map, with the type the moderator chose", async () => {
    const { submissions } = (await (await queue(admin)).json()) as { submissions: PendingSubmission[] };
    const gym = submissions.find((s) => s.place?.isNew)!;
    assert.equal((await decide(gym.id, "approve", {}, admin)).status, 400); // needs a type
    assert.equal((await decide(gym.id, "approve", { kind: "Fountain" }, user)).status, 403);
    assert.equal((await decide(gym.id, "approve", { kind: "Fountain" }, admin)).status, 200);

    const onMap = (await stationsNow()).find((s) => s.name === "Gym water fountain");
    assert.deepEqual(onMap && { fountain: onMap.fountain, bottleFiller: onMap.bottleFiller }, { fountain: true, bottleFiller: false });
    const [row] = await rows(`SELECT s.status, u.username AS moderator, s.reviewed_at IS NOT NULL AS reviewed
                                FROM submission s JOIN user u ON u.user_id = s.moderator_id WHERE s.submission_id = ${gym.id}`);
    assert.deepEqual({ ...row }, { status: "approved", moderator: "eddie", reviewed: 1 });
    assert.equal((await decide(gym.id, "approve", { kind: "Fountain" }, admin)).status, 409); // already decided
    assert.equal((await decide(999_999, "reject", {}, admin)).status, 404);
  });

  it("turns an approved place from a gray dot into a station, with the hours sent in place of those days'", async () => {
    // OpenStreetMap's hours for the place: Monday and Tuesday 6 AM to 6 PM.
    await db.query(`INSERT INTO opening_hours (location_id, day_of_week, open_time, close_time, is_24h) VALUES (${cafe}, 2, '06:00', '18:00', 0), (${cafe}, 3, '06:00', '18:00', 0)`);
    const { submissions } = (await (await queue(admin)).json()) as { submissions: PendingSubmission[] };
    assert.equal(submissions.length, 1);
    assert.equal((await decide(submissions[0].id, "approve", { kind: "Bottle filler" }, admin)).status, 200);
    const details = (await (await app.request(`${ORIGIN}/api/stations/${cafe}/details`)).json()) as { hours: { day: number; open: string | null; is24h: boolean; sentBy: string | null }[] };
    assert.deepEqual(details.hours.map((h) => [h.day, h.open, h.is24h, h.sentBy]), [
      [1, "00:00", false, "walker"],
      [2, "07:00", false, "walker"], // the suggestion's Monday, not OpenStreetMap's
      [3, "06:00", false, null],
      [7, null, true, "walker"],
    ]);
    // The import's hours sync leaves a location with suggested hours alone.
    await syncOpeningHours(db);
    assert.equal((await rows(`SELECT COUNT(*) AS n FROM opening_hours WHERE location_id = ${cafe} AND submission_id IS NOT NULL`))[0].n, 3);
    assert.ok((await stationsNow()).some((s) => s.id === cafe && s.bottleFiller));
    const dots = (await (await app.request(`${ORIGIN}/api/places?bbox=-71.07,42.355,-71.05,42.365`)).json()) as { places: PlaceSummary[] };
    assert.ok(!dots.places.some((p) => p.id === cafe));
    // import:osm leaves stations approved from suggestions alone, even though OSM doesn't list them.
    await importStations(db, [station]);
    assert.ok((await stationsNow()).some((s) => s.id === cafe));
  });

  it("keeps a rejected spot hidden, and lets a rejected place be suggested again", async () => {
    await suggestSpot({ ...spot, name: "Not a fountain" }, user);
    await suggestPlace(library, { kind: "Fountain" }, user);
    const { submissions } = (await (await queue(admin)).json()) as { submissions: PendingSubmission[] };
    for (const s of submissions) assert.equal((await decide(s.id, "reject", {}, admin)).status, 200);
    assert.deepEqual((await (await queue(admin)).json()) as object, { submissions: [] });

    const [hidden] = await rows(`SELECT l.is_active, s.status FROM submission s JOIN location l ON l.location_id = s.location_id WHERE l.name = 'Not a fountain'`);
    assert.deepEqual({ ...hidden }, { is_active: 0, status: "rejected" });
    assert.ok(!(await stationsNow()).some((s) => s.name === "Not a fountain"));
    assert.equal((await suggestPlace(library, { kind: "Fountain" }, user)).status, 201);
  });
});
