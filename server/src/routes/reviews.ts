// GET /api/stations/:id/details: a station's opening hours (and who sent them) and its reviews.
// GET /api/me/reviews: the signed-in user's own reviews, for the Account page.
// POST /api/stations/:id/reviews: a signed-in user's review of a station, optionally with its
// opening hours. Those hours go into opening_hours pointing at the review (review_id), replacing
// whatever that day had (see hoursInput.ts for how a day is stored).
import { Hono } from "hono";
import type { Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { inTransaction } from "../db.ts";
import { HoursInput, hhmm, hoursValues } from "../hoursInput.ts";
import { type AppEnv, jsonError, readJson, requireUser } from "../http.ts";
import * as sql from "../queries.ts";
import type { RateLimiter } from "../rateLimit.ts";

export type StationHours = {
  /** 1 = Sunday … 7 = Saturday, as MySQL's DAYOFWEEK(). */
  day: number;
  /** "07:00"; null when open all day. */
  open: string | null;
  close: string | null;
  is24h: boolean;
  /** The user whose review or approved suggestion sent these hours; null when they came from OpenStreetMap. */
  sentBy: string | null;
  sentAt: string | null;
};

export type StationReview = { id: number; rating: number; comment: string | null; username: string; createdAt: string; hoursDays: number };

const ONE_HOUR = 60 * 60;
const Review = z.object({
  rating: z.number({ error: "Choose a star rating." }).int().min(1, { error: "Choose a star rating." }).max(5),
  comment: z.string().trim().max(2000, { error: "Keep the review under 2,000 characters." }).optional(),
  hours: HoursInput.optional(),
});

const wholeSeconds = (date = new Date()) => new Date(Math.floor(date.getTime() / 1000) * 1000);

async function readHours(db: Pick<Pool, "query">, id: number): Promise<StationHours[]> {
  const [rows] = await db.query<RowDataPacket[]>(sql.STATION_HOURS, [id]);
  return rows.map((row) => ({
    day: row.day_of_week, open: hhmm(row.open_time), close: hhmm(row.close_time), is24h: Number(row.is_24h) === 1,
    sentBy: row.sent_by, sentAt: row.sent_at,
  }));
}

export type MyReview = { id: number; stationId: number; stationName: string | null; rating: number; comment: string | null; createdAt: string; hoursDays: number };

/** Mounted at /api/me. */
export function myReviewRoutes({ db }: { db: Pool }) {
  const app = new Hono<AppEnv>();
  app.get("/reviews", requireUser, async (c) => {
    const [rows] = await db.query<RowDataPacket[]>(sql.USER_REVIEWS, [c.get("user")!.id]);
    const reviews: MyReview[] = rows.map((row) => ({
      id: row.review_id, stationId: row.location_id, stationName: row.name, rating: row.rating,
      comment: row.comment, createdAt: row.created_at, hoursDays: Number(row.hours_days),
    }));
    return c.json({ reviews });
  });
  return app;
}

export function reviewRoutes({ db, limiter }: { db: Pool; limiter: RateLimiter }) {
  const app = new Hono<AppEnv>();
  const stationId = (text: string | undefined) => {
    const id = Number(text);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  };
  const isStation = async (id: number) => ((await db.query<RowDataPacket[]>(sql.IS_ACTIVE_STATION, [id]))[0]).length > 0;

  app.get("/:id/details", async (c) => {
    const id = stationId(c.req.param("id"));
    if (!id || !(await isStation(id))) return jsonError(c, 404, "No such station.");
    const [reviews] = await db.query<RowDataPacket[]>(sql.STATION_REVIEWS, [id]);
    return c.json({
      hours: await readHours(db, id),
      reviews: reviews.map((row): StationReview => ({
        id: row.review_id, rating: row.rating, comment: row.comment, username: row.username,
        createdAt: row.created_at, hoursDays: Number(row.hours_days),
      })),
    });
  });

  app.post("/:id/reviews", requireUser, async (c) => {
    const id = stationId(c.req.param("id"));
    if (!id) return jsonError(c, 404, "No such station.");
    const user = c.get("user")!;
    if (!limiter.hit(`review:${user.id}`, 30, ONE_HOUR)) return jsonError(c, 429, "That's a lot of reviews. Try again in an hour.");
    const body = await readJson(c, Review);
    if (body instanceof Response) return body;
    if (!(await isStation(id))) return jsonError(c, 404, "No such station.");

    const reviewId = await inTransaction(db, async (connection) => {
      const [review] = await connection.execute<ResultSetHeader>(sql.UPSERT_REVIEW, [id, user.id, body.rating, body.comment || null, wholeSeconds()]);
      for (const hours of body.hours ?? []) {
        await connection.execute(sql.DELETE_DAY_HOURS, [id, hours.day]);
        await connection.execute(sql.INSERT_REVIEW_HOURS, [id, hours.day, ...hoursValues(hours), review.insertId]);
      }
      return review.insertId;
    });
    return c.json({ review: { id: reviewId }, hours: await readHours(db, id) }, 201);
  });

  return app;
}
