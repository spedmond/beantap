import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import type { Pool } from "mysql2/promise";
import type { Config } from "./config.ts";
import { jsonError, loadUser, originCheck, requireUser, type AppEnv } from "./http.ts";
import * as sql from "./queries.ts";
import { RateLimiter } from "./rateLimit.ts";
import { authRoutes } from "./routes/auth.ts";
import { directionsRoutes } from "./routes/directions.ts";
import { placeRoutes } from "./routes/places.ts";
import { favoriteRoutes } from "./routes/favorites.ts";
import { myReviewRoutes, reviewRoutes } from "./routes/reviews.ts";
import { searchRoutes } from "./routes/search.ts";
import { stationRoutes } from "./routes/stations.ts";
import { statsRoutes } from "./routes/stats.ts";
import { submissionRoutes } from "./routes/submissions.ts";
import { serveFrontend, serveVendor } from "./static.ts";

export type AppDeps = {
  db: Pool;
  config: Config;
  /** Repo root holding index.html. Leave out to serve the API only. */
  frontendDir?: string;
  limiter?: RateLimiter;
  /** Replaced in tests, so directions don't call OpenRouteService. */
  fetch?: typeof fetch;
};

export function createApp({ db, config, frontendDir, limiter = new RateLimiter(), fetch: fetchImpl }: AppDeps) {
  const app = new Hono<AppEnv>();

  app.use("*", secureHeaders());
  app.use("/api/*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store"); // API responses carry personal data
  });
  app.use("/api/*", bodyLimit({ maxSize: 64 * 1024, onError: (c) => jsonError(c, 413, "Request body is too large.") }));
  app.use("/api/*", originCheck(config.publicOrigin));
  app.use("/api/*", loadUser(db));

  app.get("/api/health", async (c) => {
    try {
      await db.query(sql.PING);
      return c.json({ status: "ok", database: "up" });
    } catch (error) {
      console.error("Health check: database unreachable:", (error as Error).message);
      return c.json({ status: "degraded", database: "down" }, 503);
    }
  });

  app.route("/api/auth", authRoutes({ db, config, limiter }));
  app.get("/api/me", requireUser, (c) => c.json({ user: c.get("user") }));
  app.route("/api/me", myReviewRoutes({ db }));
  app.route("/api/me", favoriteRoutes({ db, limiter }));
  app.route("/api/stations", stationRoutes({ db }));
  app.route("/api/stations", reviewRoutes({ db, limiter }));
  app.route("/api/stats", statsRoutes({ db }));
  app.route("/api/places", placeRoutes({ db, limiter }));
  app.route("/api", searchRoutes({ db, config, limiter, fetch: fetchImpl }));
  app.route("/api/submissions", submissionRoutes({ db, limiter }));
  app.route("/api/directions", directionsRoutes({ db, config, limiter, fetch: fetchImpl }));

  app.all("/api/*", (c) => jsonError(c, 404, "Not found."));
  if (frontendDir) {
    app.get("/vendor/*", serveVendor());
    app.get("*", serveFrontend(frontendDir));
  }

  app.notFound((c) => c.text("Not found", 404));
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse();
    console.error(error);
    return jsonError(c, 500, "Something went wrong on our side.");
  });

  return app;
}
