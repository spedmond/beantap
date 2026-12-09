// npm run db:check: connects with the settings in server/.env and reports what's ready.
import mysql, { type RowDataPacket } from "mysql2/promise";
import { loadConfig, loadEnvFile } from "../src/config.ts";
import { connectionOptions } from "../src/db.ts";
import { explainDbError } from "../src/dbErrors.ts";
import * as sql from "../src/queries.ts";
import { describeStatement, readStatements } from "../src/sqlFiles.ts";
import { checkTables, describeProblems, readColumns } from "../src/schema.ts";
import { STATION_COLUMNS } from "../src/stationImport.ts";

/** Columns the API and the OSM importer read and write. The tables themselves come from the team's DDL. */
const API_COLUMNS: Record<string, string[]> = {
  user: ["user_id", "username", "email", "password_hash", "role", "created_at"],
  session: ["token_hash", "user_id", "created_at", "expires_at"],
  ...STATION_COLUMNS,
  // Reviews and the opening hours they send (GET /api/stations/:id/details, POST /api/stations/:id/reviews).
  review: ["review_id", "location_id", "user_id", "rating", "comment", "created_at"],
  opening_hours: ["location_id", "day_of_week", "open_time", "close_time", "is_24h", "review_id", "submission_id"],
  // The stats page (GET /api/stats).
  neighborhood: ["neighborhood_id", "name", "population", "population_year"],
  status_report: ["location_id", "status", "reported_at"],
  // Suggestions (POST /api/places/:id/suggestions, POST /api/submissions) and the moderation queue.
  submission: ["submission_id", "submitter_id", "moderator_id", "coords", "notes", "status", "location_id", "submitted_at", "reviewed_at", "station_kind"],
  submission_hours: ["submission_id", "day_of_week", "open_time", "close_time", "is_24h"],
  // Saved stations (GET, PUT and DELETE /api/me/favorites).
  favorite: ["user_id", "location_id", "saved_at"],
};

let problems = 0;
const pass = (message: string) => console.log(`  ✓ ${message}`);
const note = (message: string) => console.log(`  · ${message}`);
const fail = (message: string, hint: string) => {
  problems++;
  console.log(`  ✗ ${message}\n      → ${hint}`);
};

async function main() {
  loadEnvFile();
  const config = loadConfig();
  const url = new URL(config.databaseUrl);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  console.log(`\nConnecting to ${url.hostname}:${url.port || 3306} as ${decodeURIComponent(url.username)}…\n`);

  const connection = await mysql.createConnection({
    ...connectionOptions(config.databaseUrl, config.databaseCaFile),
    connectTimeout: 10_000,
  });
  try {
    const [[info]] = await connection.query<RowDataPacket[]>(sql.SERVER_INFO);
    const [[ssl]] = await connection.query<RowDataPacket[]>(sql.SSL_CIPHER);

    pass(`Connected: MySQL ${info.version}`);
    if (ssl?.Value) pass(`Encrypted (${ssl.Value})`);
    else note("Not encrypted (fine for a database on this computer)");

    if (!info.db) fail("No database selected", "End DATABASE_URL with the database name, e.g. …:3306/beantap");
    else if (info.charset !== "utf8mb4") fail(`Database ${info.db} uses ${info.charset}`, "Create it with CHARACTER SET utf8mb4.");
    else pass(`Database: ${info.db} (utf8mb4)`);

    console.log("\nStored programs");
    if (Number(info.logBin) === 1 && Number(info.trustCreators) !== 1) {
      fail(
        "log_bin_trust_function_creators is 0: CREATE FUNCTION and CREATE TRIGGER will fail (error 1419)",
        local
          ? "As root: SET PERSIST log_bin_trust_function_creators = 1;"
          : "Set it to 1 in a custom DB parameter group, attach the group to the database, and reboot.",
      );
    } else pass("Functions and triggers can be created");
    if (String(info.events).toUpperCase() !== "ON") {
      fail(
        `event_scheduler is ${info.events}: the daily cleanup event won't run`,
        local ? "As root: SET PERSIST event_scheduler = ON;" : "Set event_scheduler = ON in the same parameter group.",
      );
    } else pass("Event scheduler is on");

    console.log("\nTables the API uses (from the team's DDL)");
    if (info.db) {
      for (const check of checkTables(await readColumns(connection), API_COLUMNS)) {
        if (check.status === "ok") pass(`${check.table}: ${API_COLUMNS[check.table].length} columns present`);
        for (const { message, hint } of describeProblems([check], API_COLUMNS)) fail(message, hint);
      }

      // The views the API reads and the triggers that keep the data's rules (server/sql/).
      console.log("\nViews and triggers (server/sql/, npm run db:objects)");
      const wanted = [...readStatements("views.sql"), ...readStatements("triggers.sql")].map(describeStatement).filter((what) => what !== null);
      const [present] = await connection.query<RowDataPacket[]>(sql.VIEWS_AND_TRIGGERS);
      const have = new Set(present.map((row) => `${row.kind} ${row.name}`));
      for (const what of wanted) {
        if (have.has(what)) pass(what);
        else if (what.startsWith("view")) fail(`${what} is missing`, "The API reads it. Run npm run db:objects.");
        else fail(`${what} is missing`, "Run npm run db:objects (on RDS, after setting log_bin_trust_function_creators to 1).");
      }
    }
  } finally {
    await connection.end();
  }

  console.log(problems ? `\n${problems} thing(s) to fix.\n` : "\nAll good.\n");
  process.exitCode = problems ? 1 : 0;
}

main().catch((error) => {
  console.error(`  ✗ ${explainDbError(error)}\n`);
  process.exitCode = 1;
});
