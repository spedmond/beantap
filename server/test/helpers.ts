import { readFileSync } from "node:fs";
import mysql, { type Pool } from "mysql2/promise";
import type { Config } from "../src/config.ts";
import { connectionOptions, createDbPool } from "../src/db.ts";
import { readStatements } from "../src/sqlFiles.ts";

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL || undefined;
export const ORIGIN = "http://localhost:3000";

export const testConfig: Config = {
  databaseUrl: "mysql://unused@localhost/unused",
  port: 3000,
  publicOrigin: ORIGIN,
  trustProxy: false,
};

/** Recreates fixtures' stand-in tables and returns a pool. Refuses any database not named *_test. */
export async function resetTestDatabase(...fixtures: string[]): Promise<Pool> {
  const url = TEST_DATABASE_URL!;
  if (!new URL(url).pathname.slice(1).endsWith("_test")) {
    throw new Error("TEST_DATABASE_URL must name a database ending in _test: the tests drop and recreate tables.");
  }
  const connection = await mysql.createConnection({ ...connectionOptions(url), multipleStatements: true });
  try {
    await connection.query("DROP VIEW IF EXISTS active_station, station_status, neighborhood_coverage, pending_submission");
    for (const fixture of fixtures.length ? fixtures : ["auth-tables.sql"]) {
      await connection.query(readFileSync(new URL(`./fixtures/${fixture}`, import.meta.url), "utf8"));
    }
    // The real views and triggers (server/sql/), on whichever of these tables exist. A view or trigger
    // whose table this test didn't create is skipped (1146: no such table; 1054: a table an older run
    // left with other columns), as are triggers where MySQL refuses them (1419: set
    // log_bin_trust_function_creators = 1 on the test server to test those).
    for (const statement of [...readStatements("views.sql"), ...readStatements("triggers.sql")]) {
      try {
        await connection.query(statement);
      } catch (error) {
        if (![1146, 1054, 1419].includes((error as { errno?: number }).errno ?? 0)) throw error;
      }
    }
  } finally {
    await connection.end(); // also on a failure, so the test run doesn't hang on an open connection
  }
  return createDbPool(url);
}

/** "name=value" from a response's Set-Cookie, ready to send back in a Cookie header. */
export function cookieFrom(response: Response): string {
  const header = response.headers.get("set-cookie");
  if (!header) throw new Error("Response has no Set-Cookie header");
  return header.split(";")[0];
}

type RequestApp = { request: (input: string, init?: RequestInit) => Response | Promise<Response> };

export function postJson(app: RequestApp, path: string, body: unknown, headers: Record<string, string> = {}) {
  return app.request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}
