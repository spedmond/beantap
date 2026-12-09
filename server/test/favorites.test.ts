// Saved stations (the favorite table), against a real MySQL. Skipped unless TEST_DATABASE_URL is set.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { createApp } from "../src/app.ts";
import { importPlaces } from "../src/placeImport.ts";
import { importStations } from "../src/stationImport.ts";
import { cookieFrom, ORIGIN, postJson, resetTestDatabase, TEST_DATABASE_URL, testConfig } from "./helpers.ts";

const skip = TEST_DATABASE_URL ? false : "set TEST_DATABASE_URL to run the database tests";

describe("saved stations", { skip }, () => {
  let pool: Pool;
  let db: PoolConnection;
  let app: ReturnType<typeof createApp>;
  let fountain: number;
  let filler: number;
  let cafe: number;
  let walker: string;
  let joanne: string;
  const send = (method: "PUT" | "DELETE", id: number, cookie?: string) =>
    app.request(`${ORIGIN}/api/me/favorites/${id}`, { method, headers: cookie ? { cookie } : {} });
  const saved = async (cookie: string) =>
    ((await (await app.request(`${ORIGIN}/api/me/favorites`, { headers: { cookie } })).json()) as { favorites: number[] }).favorites;

  before(async () => {
    pool = await resetTestDatabase("auth-tables.sql", "station-tables.sql");
    db = await pool.getConnection();
    app = createApp({ db: pool, config: testConfig });
    const station = (osmId: number, name: string) => ({
      osmType: "node" as const, osmId, name, lat: 42.35, lng: -71.07, address: null, openingHours: null, bottleFiller: true, fountain: false, seasonal: false,
    });
    await importStations(db, [station(60_000_000_001, "Park fountain"), station(60_000_000_002, "Gym filler")]);
    await importPlaces(db, [{ osmType: "node", osmId: 60_000_000_003, name: "Corner cafe", lat: 42.351, lng: -71.071, address: null }]);
    const id = async (osmId: number) => (await db.query<RowDataPacket[]>(`SELECT location_id FROM location WHERE osm_id = ${osmId}`))[0][0].location_id as number;
    [fountain, filler, cafe] = [await id(60_000_000_001), await id(60_000_000_002), await id(60_000_000_003)];
    walker = cookieFrom(await postJson(app, "/api/auth/signup", { username: "walker", email: "walker@example.com", password: "long enough pw" }));
    joanne = cookieFrom(await postJson(app, "/api/auth/signup", { username: "joanne", email: "joanne@example.com", password: "long enough pw" }));
  });
  after(async () => {
    db?.release();
    await pool?.end();
  });

  it("needs a signed-in user", async () => {
    assert.equal((await app.request(`${ORIGIN}/api/me/favorites`)).status, 401);
    assert.equal((await send("PUT", fountain)).status, 401);
    assert.equal((await send("DELETE", fountain)).status, 401);
  });

  it("saves stations, newest first, and only for that user", async () => {
    assert.equal((await send("PUT", fountain, walker)).status, 204);
    await db.query(`UPDATE favorite SET saved_at = saved_at - INTERVAL 1 MINUTE`); // so the next one is newer
    assert.equal((await send("PUT", filler, walker)).status, 204);
    assert.equal((await send("PUT", fountain, walker)).status, 204); // again: no change
    assert.deepEqual(await saved(walker), [filler, fountain]);
    assert.deepEqual(await saved(joanne), []);
  });

  it("only saves active stations", async () => {
    assert.equal((await send("PUT", cafe, walker)).status, 404); // a gray dot, not a station
    assert.equal((await send("PUT", 999_999, walker)).status, 404);
    // A station that leaves OpenStreetMap keeps its row but drops off the list.
    await db.query(`UPDATE location SET is_active = FALSE WHERE location_id = ${filler}`);
    assert.deepEqual(await saved(walker), [fountain]);
    await db.query(`UPDATE location SET is_active = TRUE WHERE location_id = ${filler}`);
  });

  it("unsaves", async () => {
    assert.equal((await send("DELETE", filler, walker)).status, 204);
    assert.equal((await send("DELETE", filler, walker)).status, 204); // already gone
    assert.deepEqual(await saved(walker), [fountain]);
  });
});
