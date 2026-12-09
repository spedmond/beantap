// GET /api/places?bbox=…: places on screen that aren't refill stations (the map's gray dots).
// POST /api/places/:id/suggestions: a signed-in user suggests one is a refill station, saying which
// type and, if they know, its opening hours.
import { Hono } from "hono";
import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { inTransaction } from "../db.ts";
import { HoursInput } from "../hoursInput.ts";
import { type AppEnv, jsonError, readJson, requireUser } from "../http.ts";
import * as sql from "../queries.ts";
import type { RateLimiter } from "../rateLimit.ts";
import { KIND_COLUMN, kind, saveSuggestedHours } from "./submissions.ts";

export type PlaceSummary = {
  id: number;
  name: string;
  lat: number;
  lng: number;
  address: string | null;
  /** Someone has suggested it as a refill station and a moderator hasn't decided yet. */
  suggested: boolean;
};

/** Widest box accepted, in degrees. The map asks from zoom 15, which is under 0.17° across even on a 4K screen. */
export const MAX_SPAN = 0.2;
export const PLACE_LIMIT = 3000;
const ONE_HOUR = 60 * 60;

/** "west,south,east,north" → numbers, or null if it isn't a small box around Boston. */
function parseBox(text: string | undefined): [number, number, number, number] | null {
  const parts = text?.split(",").map(Number) ?? [];
  if (parts.length !== 4 || !parts.every(Number.isFinite)) return null;
  const [west, south, east, north] = parts;
  if (west >= east || south >= north || east - west > MAX_SPAN || north - south > MAX_SPAN) return null;
  if (south < -90 || north > 90 || west < -180 || east > 180) return null;
  return [west, south, east, north];
}

const Suggestion = z.object({
  kind,
  notes: z.string().trim().max(500, { error: "Keep notes under 500 characters." }).optional(),
  hours: HoursInput.optional(),
});

export function placeRoutes({ db, limiter }: { db: Pool; limiter: RateLimiter }) {
  const app = new Hono<AppEnv>();

  app.get("/", async (c) => {
    const box = parseBox(c.req.query("bbox"));
    if (!box) return jsonError(c, 400, `Send bbox=west,south,east,north, at most ${MAX_SPAN}° across.`);
    const [west, south, east, north] = box;
    // WKT in SRID 4326 is latitude first.
    const area = `POLYGON((${south} ${west}, ${south} ${east}, ${north} ${east}, ${north} ${west}, ${south} ${west}))`;
    const [rows] = await db.query<RowDataPacket[]>(sql.PLACES_IN_AREA, [area, PLACE_LIMIT]);
    const places: PlaceSummary[] = rows.map((row) => ({
      id: row.location_id,
      name: row.name ?? "Unnamed place",
      lat: row.lat,
      lng: row.lng,
      address: row.address,
      suggested: Number(row.suggested) === 1,
    }));
    return c.json({ places, truncated: places.length === PLACE_LIMIT });
  });

  app.post("/:id/suggestions", requireUser, async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isSafeInteger(id) || id <= 0) return jsonError(c, 404, "No such place.");
    const user = c.get("user")!;
    if (!limiter.hit(`suggest:${user.id}`, 20, ONE_HOUR)) {
      return jsonError(c, 429, "That's a lot of suggestions. Try again in an hour.");
    }
    const body = await readJson(c, Suggestion);
    if (body instanceof Response) return body;

    const [[place]] = await db.query<RowDataPacket[]>(sql.PLACE_STATUS, [id]);
    if (!place || Number(place.is_active) === 0) return jsonError(c, 404, "No such place.");
    if (Number(place.is_station) === 1) return jsonError(c, 409, "This place is already a refill station.");

    try {
      // The submission keeps the place's position, so it still says where even if the place goes away.
      const submissionId = await inTransaction(db, async (connection) => {
        const [insert] = await connection.execute<ResultSetHeader>(sql.INSERT_SUGGESTION, [user.id, body.notes || null, KIND_COLUMN[body.kind], id]);
        await saveSuggestedHours(connection, insert.insertId, body.hours);
        return insert.insertId;
      });
      return c.json({ suggestion: { id: submissionId, placeId: id, status: "pending" } }, 201);
    } catch (error) {
      // submission.location_id is UNIQUE: one suggestion per place.
      if ((error as { code?: string }).code === "ER_DUP_ENTRY") {
        return jsonError(c, 409, "Someone already suggested this place. A moderator will look at it.");
      }
      throw error;
    }
  });

  return app;
}
