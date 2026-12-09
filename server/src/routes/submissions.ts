// POST /api/submissions: a signed-in user suggests a refill station at a spot they put a pin on.
// GET /api/submissions: the moderation queue, every pending suggestion (moderators and admins).
// POST /api/submissions/:id/approve and /:id/reject: a moderator's decision.
// Suggestions for places already on the map (the gray dots) come in through POST /api/places/:id/suggestions
// and land in the same queue. Either kind says what type of station it is, and can send opening
// hours: those wait in submission_hours until a moderator approves, then go into opening_hours.
import { type Context, Hono } from "hono";
import type { PoolConnection, Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { inTransaction } from "../db.ts";
import { z } from "zod";
import { isNearBoston } from "../directions.ts";
import { type DayHoursInput, HoursInput, hhmm, hoursValues } from "../hoursInput.ts";
import { type AppEnv, jsonError, readJson, requireStaff, requireUser } from "../http.ts";
import * as sql from "../queries.ts";
import type { RateLimiter } from "../rateLimit.ts";

const KINDS = ["Bottle filler", "Fountain"] as const;
export type Kind = (typeof KINDS)[number];
/** submission.station_kind's values. */
export const KIND_COLUMN: Record<Kind, string> = { "Bottle filler": "bottle_filler", Fountain: "fountain" };
const KIND_FROM_COLUMN: Record<string, Kind> = { bottle_filler: "Bottle filler", fountain: "Fountain" };

/** One day of a suggestion's opening hours. A closed day opens and closes at "00:00". */
export type SuggestedHours = { day: number; open: string | null; close: string | null; is24h: boolean };

export type PendingSubmission = {
  id: number;
  submittedAt: string;
  submitter: string;
  notes: string | null;
  lat: number;
  lng: number;
  /** The type the suggester says it is; null on suggestions from before the form asked. */
  kind: Kind | null;
  hours: SuggestedHours[];
  /** A new spot sent with the suggestion, or a place already on the map; null if that place was deleted. */
  place: { id: number; name: string | null; address: string | null; isNew: boolean; kind: Kind | null } | null;
};

const ONE_HOUR = 60 * 60;
/** water_station's bottle_filler, fountain and seasonal columns for a kind. */
const flags = (kind: Kind) => [kind === "Bottle filler" ? 1 : 0, kind === "Fountain" ? 1 : 0, 0];
const wholeSeconds = (date = new Date()) => new Date(Math.floor(date.getTime() / 1000) * 1000); // DATETIME keeps whole seconds

export const kind = z.enum(KINDS, { error: "Choose bottle filler or fountain." });

/** Saves the opening hours sent with a suggestion, to wait with it for a moderator. */
export async function saveSuggestedHours(connection: PoolConnection, submissionId: number, hours: DayHoursInput[] = []) {
  for (const day of hours) {
    await connection.execute(sql.INSERT_SUBMISSION_HOURS, [submissionId, day.day, ...hoursValues(day)]);
  }
}

const NewSpot = z.object({
  name: z.string().trim().min(1, { error: "Give the place a name." }).max(255, { error: "Keep the name under 255 characters." }),
  kind,
  address: z.string().trim().max(255, { error: "Keep the address under 255 characters." }).optional(),
  notes: z.string().trim().max(500, { error: "Keep notes under 500 characters." }).optional(),
  hours: HoursInput.optional(),
  lat: z.number({ error: "Put the pin on the map first." }).min(-90).max(90),
  lng: z.number({ error: "Put the pin on the map first." }).min(-180).max(180),
});
const Decision = z.object({ kind });

export function submissionRoutes({ db, limiter }: { db: Pool; limiter: RateLimiter }) {
  const app = new Hono<AppEnv>();

  app.post("/", requireUser, async (c) => {
    const user = c.get("user")!;
    // Shared with place suggestions: 20 an hour in all.
    if (!limiter.hit(`suggest:${user.id}`, 20, ONE_HOUR)) {
      return jsonError(c, 429, "That's a lot of suggestions. Try again in an hour.");
    }
    const body = await readJson(c, NewSpot);
    if (body instanceof Response) return body;
    if (!isNearBoston(body.lat, body.lng)) return jsonError(c, 400, "RefillMap covers Boston. Put the pin in or near the city.");

    const point = JSON.stringify({ type: "Point", coordinates: [body.lng, body.lat] }); // GeoJSON is lng, lat
    const created = await inTransaction(db, async (connection) => {
      const [location] = await connection.execute<ResultSetHeader>(sql.INSERT_SUGGESTED_LOCATION, [
        body.name, point, body.address || null, wholeSeconds(),
      ]);
      await connection.execute(sql.INSERT_WATER_STATION, [location.insertId, ...flags(body.kind)]);
      const [submission] = await connection.execute<ResultSetHeader>(sql.INSERT_SUGGESTION, [
        user.id, body.notes || null, KIND_COLUMN[body.kind], location.insertId,
      ]);
      await saveSuggestedHours(connection, submission.insertId, body.hours);
      return { id: submission.insertId, locationId: location.insertId };
    });
    return c.json({ suggestion: { ...created, status: "pending" } }, 201);
  });

  app.get("/", requireStaff, async (c) => {
    const [rows] = await db.query<RowDataPacket[]>(sql.PENDING_SUBMISSIONS);
    const [hourRows] = await db.query<RowDataPacket[]>(sql.PENDING_SUBMISSION_HOURS);
    const hours = new Map<number, SuggestedHours[]>();
    for (const row of hourRows) {
      const list = hours.get(row.submission_id) ?? [];
      list.push({ day: row.day_of_week, open: hhmm(row.open_time), close: hhmm(row.close_time), is24h: Number(row.is_24h) === 1 });
      hours.set(row.submission_id, list);
    }
    const submissions: PendingSubmission[] = rows.map((row) => ({
      id: row.submission_id,
      submittedAt: row.submitted_at,
      submitter: row.submitter,
      notes: row.notes,
      lat: row.lat,
      lng: row.lng,
      kind: KIND_FROM_COLUMN[row.station_kind] ?? null,
      hours: hours.get(row.submission_id) ?? [],
      place: row.location_id === null ? null : {
        id: row.location_id,
        name: row.name,
        address: row.address,
        isNew: row.source === "user_submission",
        kind: row.bottle_filler === 1 ? "Bottle filler" : row.fountain === 1 ? "Fountain" : null,
      },
    }));
    return c.json({ submissions });
  });

  /** Approving takes the station type the moderator settled on; rejecting takes nothing. */
  const review = (decision: "approve" | "reject") => async (c: Context<AppEnv>) => {
    const id = Number(c.req.param("id"));
    if (!Number.isSafeInteger(id) || id <= 0) return jsonError(c, 404, "No such suggestion.");
    let type: Kind | null = null;
    if (decision === "approve") {
      const body = await readJson(c, Decision);
      if (body instanceof Response) return body;
      type = body.kind;
    }
    const moderator = c.get("user")!;

    return inTransaction(db, async (connection) => {
      const [[row]] = await connection.query<RowDataPacket[]>(sql.SUBMISSION_FOR_REVIEW, [id]);
      if (!row) return jsonError(c, 404, "No such suggestion.");
      if (row.status !== "pending") return jsonError(c, 409, `A moderator already ${row.status} this suggestion.`);
      const now = wholeSeconds();
      if (type) {
        if (row.location_id === null) return jsonError(c, 409, "The place this was about is gone, so it can't be approved. Reject it instead.");
        const values = flags(type);
        await connection.execute(sql.UPSERT_WATER_STATION, [row.location_id, ...values, ...values]);
        // The hours sent with it replace those days' hours (an OpenStreetMap place may have some).
        await connection.execute(sql.CLEAR_DAYS_FROM_SUBMISSION, [row.location_id, id]);
        await connection.execute(sql.COPY_SUBMISSION_HOURS, [row.location_id, id]);
        await connection.execute(sql.SHOW_SUGGESTED_LOCATION, [row.location_id]);
        await connection.execute(sql.APPROVE_SUBMISSION, [moderator.id, now, id]);
      } else {
        await connection.execute(sql.REJECT_SUBMISSION, [moderator.id, now, row.source === "osm" ? null : row.location_id, id]);
      }
      return c.json({ submission: { id, status: type ? "approved" : "rejected", locationId: row.location_id } });
    });
  };
  app.post("/:id/approve", requireStaff, review("approve"));
  app.post("/:id/reject", requireStaff, review("reject"));

  return app;
}
