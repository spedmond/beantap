// POST /api/submissions: a signed-in user suggests a refill station at a spot they put a pin on.
// GET /api/submissions: the moderation queue, every pending suggestion (moderators and admins).
// POST /api/submissions/:id/approve and /:id/reject: a moderator's decision.
// Suggestions for places already on the map (the gray dots) come in through POST /api/places/:id/suggestions
// and land in the same queue.
import { type Context, Hono } from "hono";
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { isNearBoston } from "../directions.ts";
import { type AppEnv, jsonError, readJson, requireStaff, requireUser } from "../http.ts";
import * as sql from "../queries.ts";
import type { RateLimiter } from "../rateLimit.ts";

const KINDS = ["Bottle filler", "Fountain"] as const;
export type Kind = (typeof KINDS)[number];

export type PendingSubmission = {
  id: number;
  submittedAt: string;
  submitter: string;
  notes: string | null;
  lat: number;
  lng: number;
  /** A new spot sent with the suggestion, or a place already on the map; null if that place was deleted. */
  place: { id: number; name: string | null; address: string | null; isNew: boolean; kind: Kind | null } | null;
};

const ONE_HOUR = 60 * 60;
/** water_station's bottle_filler, fountain and seasonal columns for a kind. */
const flags = (kind: Kind) => [kind === "Bottle filler" ? 1 : 0, kind === "Fountain" ? 1 : 0, 0];
const wholeSeconds = (date = new Date()) => new Date(Math.floor(date.getTime() / 1000) * 1000); // DATETIME keeps whole seconds

const kind = z.enum(KINDS, { error: "Choose bottle filler or fountain." });
const NewSpot = z.object({
  name: z.string().trim().min(1, { error: "Give the place a name." }).max(255, { error: "Keep the name under 255 characters." }),
  kind,
  address: z.string().trim().max(255, { error: "Keep the address under 255 characters." }).optional(),
  notes: z.string().trim().max(500, { error: "Keep notes under 500 characters." }).optional(),
  lat: z.number({ error: "Put the pin on the map first." }).min(-90).max(90),
  lng: z.number({ error: "Put the pin on the map first." }).min(-180).max(180),
});
const Decision = z.object({ kind });

/** Runs `work` in a transaction on one connection: all of it is written, or none. */
async function inTransaction<T>(db: Pool, work: (connection: PoolConnection) => Promise<T>): Promise<T> {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const result = await work(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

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
        user.id, body.notes || null, location.insertId,
      ]);
      return { id: submission.insertId, locationId: location.insertId };
    });
    return c.json({ suggestion: { ...created, status: "pending" } }, 201);
  });

  app.get("/", requireStaff, async (c) => {
    const [rows] = await db.query<RowDataPacket[]>(sql.PENDING_SUBMISSIONS);
    const submissions: PendingSubmission[] = rows.map((row) => ({
      id: row.submission_id,
      submittedAt: row.submitted_at,
      submitter: row.submitter,
      notes: row.notes,
      lat: row.lat,
      lng: row.lng,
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
