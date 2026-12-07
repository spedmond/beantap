// npm run import:places: loads Boston's named places (businesses, libraries, schools, parks) from
// OpenStreetMap into location, without a water_station row. They're the map's gray dots, which
// signed-in users can suggest as refill stations.
//
//   npm run import:places                 download from Overpass, then write to the database in server/.env
//   npm run import:places -- --dry-run    download and show what would be imported (no database needed)
//   npm run import:places -- --cached     reuse data/osm-places.json from the last download
//
// Run it after import:osm on a fresh database. It never changes a location that's a refill station.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import mysql from "mysql2/promise";
import { loadConfig, loadEnvFile, serverDir } from "../src/config.ts";
import { connectionOptions } from "../src/db.ts";
import { explainDbError } from "../src/dbErrors.ts";
import { assignNeighborhoods, NEIGHBORHOOD_COLUMNS } from "../src/neighborhoods.ts";
import { fetchOverpass, parsePlaces, PLACES_QUERY, type Place } from "../src/osm.ts";
import { importPlaces, PLACE_COLUMNS } from "../src/placeImport.ts";
import { checkTables, describeProblems, readColumns } from "../src/schema.ts";
import { textLimits } from "../src/stationImport.ts";

const SNAPSHOT = resolve(serverDir, "data/osm-places.json");

type Snapshot = {
  source: string;
  license: string;
  osmDataAsOf: string | null;
  downloadedAt: string;
  places: Place[];
};

async function download(): Promise<Snapshot> {
  console.log("Downloading Boston's places from OpenStreetMap (takes one to three minutes)…");
  const response = await fetchOverpass(PLACES_QUERY, { log: (message) => console.log(`  ${message}`) });
  const snapshot: Snapshot = {
    source: "OpenStreetMap via the Overpass API",
    license: "© OpenStreetMap contributors, ODbL 1.0 (https://www.openstreetmap.org/copyright)",
    osmDataAsOf: response.osm3s?.timestamp_osm_base ?? null,
    downloadedAt: new Date().toISOString(),
    places: parsePlaces(response),
  };
  mkdirSync(dirname(SNAPSHOT), { recursive: true });
  // One place per line keeps the file small and readable in diffs.
  const { places, ...header } = snapshot;
  const top = JSON.stringify(header, null, 2).slice(0, -2);
  writeFileSync(SNAPSHOT, `${top},\n  "places": [\n${places.map((p) => `    ${JSON.stringify(p)}`).join(",\n")}\n  ]\n}\n`);
  console.log(`Saved ${relative(process.cwd(), SNAPSHOT)}`);
  return snapshot;
}

function readSnapshot(): Snapshot {
  try {
    return JSON.parse(readFileSync(SNAPSHOT, "utf8")) as Snapshot;
  } catch {
    throw new Error(`No saved download at ${relative(process.cwd(), SNAPSHOT)}. Run without --cached first.`);
  }
}

function summarize({ places, osmDataAsOf }: Snapshot) {
  console.log(`\n${places.length} places (OpenStreetMap data as of ${osmDataAsOf ?? "unknown"})`);
  console.log(`  ${places.filter((p) => p.address).length} with an address`);
  console.log(`  e.g. ${places.slice(0, 3).map((p) => p.name).join("; ")}\n`);
}

async function main() {
  const { values } = parseArgs({ options: { "dry-run": { type: "boolean" }, cached: { type: "boolean" } } });
  const snapshot = values.cached ? readSnapshot() : await download();
  summarize(snapshot);
  if (values["dry-run"]) {
    console.log("Dry run: the database was not touched.");
    return;
  }

  loadEnvFile();
  const config = loadConfig();
  const connection = await mysql.createConnection({
    ...connectionOptions(config.databaseUrl, config.databaseCaFile),
    connectTimeout: 10_000,
  });
  try {
    const columns = await readColumns(connection);
    const problems = describeProblems(checkTables(columns, PLACE_COLUMNS), PLACE_COLUMNS);
    if (problems.length) {
      for (const { message, hint } of problems) console.log(`  ✗ ${message}\n      → ${hint}`);
      console.log("\nRun the team's DDL first, then try again. Nothing was imported.");
      process.exitCode = 1;
      return;
    }

    const database = decodeURIComponent(new URL(config.databaseUrl).pathname.slice(1)) || "the database";
    const result = await importPlaces(connection, snapshot.places, { limits: textLimits(columns) });
    console.log(
      `Imported into ${database}: ${result.added} added, ${result.changed} updated, ${result.unchanged} unchanged, ` +
        `${result.deactivated} marked inactive (no longer in OpenStreetMap), ${result.stations} already refill stations.`,
    );
    if (checkTables(columns, NEIGHBORHOOD_COLUMNS).every((check) => check.status === "ok")) {
      const assigned = await assignNeighborhoods(connection);
      console.log(`Neighborhoods: ${assigned.inNeighborhood} locations in one, ${assigned.outside} outside (${assigned.changed} changed).`);
    }
  } finally {
    await connection.end();
  }
}

main().catch((error) => {
  console.error(`  ✗ ${explainDbError(error)}\n`);
  process.exitCode = 1;
});
