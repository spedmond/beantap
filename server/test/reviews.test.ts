// Reviews, and the opening hours a review can send, against a real MySQL. Skipped unless TEST_DATABASE_URL is set.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { createApp } from "../src/app.ts";
import { syncOpeningHours } from "../src/openingHours.ts";
import type { StationHours, StationReview } from "../src/routes/reviews.ts";
import { importStations } from "../src/stationImport.ts";
import { cookieFrom, ORIGIN, postJson, resetTestDatabase, TEST_DATABASE_URL, testConfig } from "./helpers.ts";

const skip = TEST_DATABASE_URL ? false : "set TEST_DATABASE_URL to run the database tests";
// Days are 1 = Sunday … 7 = Saturday, as MySQL's DAYOFWEEK().
const MONDAY = 2;
const TUESDAY = 3;
const SUNDAY = 1;

describe("reviews and the opening hours they send", { skip }, () => {
  let pool: Pool;
  let db: PoolConnection;
  let app: ReturnType<typeof createApp>;
  let station: number;
  let walker: string;
  let jo: string;
  const details = async () =>
    (await (await app.request(`${ORIGIN}/api/stations/${station}/details`)).json()) as { hours: StationHours[]; reviews: StationReview[] };
  const review = (body: object, cookie?: string, id = station) => postJson(app, `/api/stations/${id}/reviews`, body, cookie ? { cookie } : {});
  const rows = async () =>
    (await db.query<RowDataPacket[]>("SELECT day_of_week, TIME_FORMAT(open_time, '%H:%i') AS open, review_id FROM opening_hours WHERE location_id = ? ORDER BY day_of_week", [station]))[0];

  before(async () => {
    pool = await resetTestDatabase("auth-tables.sql", "station-tables.sql");
    db = await pool.getConnection();
    app = createApp({ db: pool, config: testConfig });
    // OpenStreetMap says 6 to 22 every day.
    await importStations(db, [{
      osmType: "node", osmId: 50_000_000_001, name: "Library fountain", lat: 42.35, lng: -71.07,
      address: null, openingHours: "Mo-Su 06:00-22:00", bottleFiller: true, fountain: true, seasonal: false,
    }]);
    await syncOpeningHours(db);
    station = (await db.query<RowDataPacket[]>("SELECT location_id FROM location WHERE osm_id = 50000000001"))[0][0].location_id;
    walker = cookieFrom(await postJson(app, "/api/auth/signup", { username: "walker", email: "walker@example.com", password: "long enough pw" }));
    jo = cookieFrom(await postJson(app, "/api/auth/signup", { username: "joanne", email: "joanne@example.com", password: "long enough pw" }));
  });
  after(async () => {
    db?.release();
    await pool?.end();
  });

  it("needs a signed-in user, a station, a rating and real times", async () => {
    assert.equal((await review({ rating: 4 })).status, 401);
    assert.equal((await review({ rating: 4 }, walker, 999_999)).status, 404);
    assert.equal((await review({ rating: 0 }, walker)).status, 400);
    assert.equal((await review({ rating: 4, hours: [{ day: MONDAY, kind: "open", open: "7am", close: "21:00" }] }, walker)).status, 400);
    assert.equal((await review({ rating: 4, hours: [{ day: MONDAY, kind: "24h" }, { day: MONDAY, kind: "closed" }] }, walker)).status, 400);
  });

  it("puts a review's hours on those days, pointing at the review, and keeps the other days", async () => {
    const res = await review({ rating: 5, comment: "Cold and quick", hours: [{ day: MONDAY, kind: "open", open: "07:00", close: "21:00" }, { day: TUESDAY, kind: "24h" }] }, walker);
    assert.equal(res.status, 201);
    const { review: sent } = (await res.json()) as { review: { id: number } };
    const now = await rows();
    assert.equal(now.length, 7);
    assert.deepEqual(now.filter((r) => r.review_id !== null).map((r) => [r.day_of_week, r.open, r.review_id]), [[MONDAY, "07:00", sent.id], [TUESDAY, null, sent.id]]);
    assert.ok(now.filter((r) => r.review_id === null).every((r) => r.open === "06:00"), "the other days are still OpenStreetMap's");

    const { hours, reviews } = await details();
    assert.deepEqual(hours.find((h) => h.day === MONDAY), { day: MONDAY, open: "07:00", close: "21:00", is24h: false, sentBy: "walker", sentAt: hours.find((h) => h.day === MONDAY)!.sentAt });
    assert.equal(hours.find((h) => h.day === SUNDAY)?.sentBy, null);
    assert.deepEqual(reviews.map((r) => [r.username, r.rating, r.comment, r.hoursDays]), [["walker", 5, "Cold and quick", 2]]);
  });

  it("updates a user's review instead of adding a second, and stores a day marked closed", async () => {
    const res = await review({ rating: 3, hours: [{ day: SUNDAY, kind: "closed" }] }, walker);
    assert.equal(res.status, 201);
    const { reviews } = await details();
    assert.deepEqual(reviews.map((r) => [r.username, r.rating, r.comment]), [["walker", 3, null]]);
    const sunday = (await rows()).find((r) => r.day_of_week === SUNDAY)!;
    assert.equal(sunday.open, "00:00"); // closed: opens and closes at midnight
    assert.notEqual(sunday.review_id, null);
    // Another person's review is its own.
    await review({ rating: 4, comment: "Line at noon" }, jo);
    assert.equal((await details()).reviews.length, 2);
  });

  it("lists a user's own reviews, with the station each is of", async () => {
    const mine = (cookie?: string) => app.request(`${ORIGIN}/api/me/reviews`, { headers: cookie ? { cookie } : {} });
    assert.equal((await mine()).status, 401);
    const { reviews } = (await (await mine(walker)).json()) as { reviews: { stationId: number; stationName: string; rating: number }[] };
    assert.deepEqual(reviews.map((r) => [r.stationId, r.stationName, r.rating]), [[station, "Library fountain", 3]]);
  });

  it("keeps hours users sent when OpenStreetMap's are synced again", async () => {
    const before = await rows();
    await syncOpeningHours(db);
    assert.deepEqual(await rows(), before);
  });

  it("keeps a deleted review's hours, without saying who sent them", async () => {
    await db.query("DELETE FROM review WHERE user_id = (SELECT user_id FROM user WHERE username = 'walker')");
    const monday = (await rows()).find((r) => r.day_of_week === MONDAY)!;
    assert.deepEqual({ open: monday.open, review_id: monday.review_id }, { open: "07:00", review_id: null });
  });
});
