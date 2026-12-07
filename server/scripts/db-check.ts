// npm run db:check: connects with the settings in server/.env and reports what's ready.
import mysql, { type RowDataPacket } from "mysql2/promise";
import { loadConfig, loadEnvFile } from "../src/config.ts";
import { connectionOptions } from "../src/db.ts";
import { explainDbError } from "../src/dbErrors.ts";
import { checkTables, describeProblems, readColumns } from "../src/schema.ts";
import { STATION_COLUMNS } from "../src/stationImport.ts";

/** Columns the API and the OSM importer read and write. The tables themselves come from the team's DDL. */
const API_COLUMNS: Record<string, string[]> = {
  user: ["user_id", "username", "email", "password_hash", "role", "created_at"],
  session: ["token_hash", "user_id", "created_at", "expires_at"],
  ...STATION_COLUMNS,
  // Suggestions from the map's gray dots (POST /api/places/:id/suggestions).
  submission: ["submission_id", "submitter_id", "coords", "notes", "status", "location_id"],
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
    const [[info]] = await connection.query<RowDataPacket[]>(
      `SELECT VERSION() AS version, DATABASE() AS db, @@character_set_database AS charset,
              @@log_bin AS logBin, @@log_bin_trust_function_creators AS trustCreators, @@event_scheduler AS events`,
    );
    const [[ssl]] = await connection.query<RowDataPacket[]>("SHOW SESSION STATUS LIKE 'Ssl_cipher'");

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
