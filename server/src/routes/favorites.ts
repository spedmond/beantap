// Saved stations (the heart on a station's page), in the team's favorite table. Mounted at /api/me:
// GET /api/me/favorites: the signed-in user's saved stations, as location ids, newest first.
// PUT /api/me/favorites/:id: saves a station (saving it again changes nothing).
// DELETE /api/me/favorites/:id: unsaves it.
import { Hono } from "hono";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { type AppEnv, jsonError, requireUser } from "../http.ts";
import * as sql from "../queries.ts";
import type { RateLimiter } from "../rateLimit.ts";

const ONE_HOUR = 60 * 60;
const wholeSeconds = (date = new Date()) => new Date(Math.floor(date.getTime() / 1000) * 1000); // DATETIME keeps whole seconds

export function favoriteRoutes({ db, limiter }: { db: Pool; limiter: RateLimiter }) {
  const app = new Hono<AppEnv>();
  const stationId = (text: string | undefined) => {
    const id = Number(text);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  };

  app.get("/favorites", requireUser, async (c) => {
    const [rows] = await db.query<RowDataPacket[]>(sql.USER_FAVORITES, [c.get("user")!.id]);
    return c.json({ favorites: rows.map((row) => row.location_id as number) });
  });

  app.put("/favorites/:id", requireUser, async (c) => {
    const user = c.get("user")!;
    const id = stationId(c.req.param("id"));
    if (!limiter.hit(`favorite:${user.id}`, 300, ONE_HOUR)) return jsonError(c, 429, "That's a lot of saving. Try again in an hour.");
    if (!id || (await db.query<RowDataPacket[]>(sql.IS_ACTIVE_STATION, [id]))[0].length === 0) return jsonError(c, 404, "No such station.");
    await db.execute(sql.SAVE_FAVORITE, [user.id, id, wholeSeconds()]);
    return c.body(null, 204);
  });

  app.delete("/favorites/:id", requireUser, async (c) => {
    const id = stationId(c.req.param("id"));
    if (!id) return jsonError(c, 404, "No such station.");
    await db.execute(sql.REMOVE_FAVORITE, [c.get("user")!.id, id]);
    return c.body(null, 204);
  });

  return app;
}
