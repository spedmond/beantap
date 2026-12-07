// npm run import:neighborhoods: loads Boston's 26 neighborhoods (outlines and 2020 population) into
// the neighborhood table, then records which neighborhood each location is in.
//
//   npm run import:neighborhoods                 download from Analyze Boston, then write to the database in server/.env
//   npm run import:neighborhoods -- --dry-run    download and show what would be imported (no database needed)
//   npm run import:neighborhoods -- --cached     reuse data/boston-neighborhoods.json from the last download
//
// npm run import:osm also fills in neighborhood_id for new stations once this has run.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { inflateRawSync } from "node:zlib";
import mysql from "mysql2/promise";
import { loadConfig, loadEnvFile, serverDir } from "../src/config.ts";
import { connectionOptions } from "../src/db.ts";
import { explainDbError } from "../src/dbErrors.ts";
import { assignNeighborhoods, importNeighborhoods, NEIGHBORHOOD_COLUMNS, parseNeighborhoods, type Neighborhood } from "../src/neighborhoods.ts";
import { checkTables, describeProblems, readColumns } from "../src/schema.ts";

const SNAPSHOT = resolve(serverDir, "data/boston-neighborhoods.json");

// https://data.boston.gov/dataset/bpda-neighborhood-boundaries
const BOUNDARIES_URL =
  "https://data.boston.gov/dataset/bf1a7b50-4c72-4637-b0fa-11d632e3aff1/resource/e5849875-a6f6-4c9c-9d8a-5048b0fbd03e/download/boston_neighborhood_boundaries.geojson";
// https://data.boston.gov/dataset/historical-boston-population-estimates-1950-2020-neighborhood-level
const POPULATION_URL =
  "https://data.boston.gov/dataset/e39175ba-f394-445d-bec1-ef340019a603/resource/8ad2871a-fd99-416d-aacf-1b420346d218/download/neighborhood_level_1950_2020.zip";

type Snapshot = {
  source: string;
  license: string;
  downloadedAt: string;
  neighborhoods: Neighborhood[];
};

async function get(url: string): Promise<Buffer> {
  const response = await fetch(url, { headers: { "user-agent": "water-station-importer/0.1" } });
  if (!response.ok) throw new Error(`Analyze Boston answered HTTP ${response.status} for ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Reads one file out of a .zip. Enough for Analyze Boston's downloads (no zip64 or encryption). */
function unzipFile(zip: Buffer, fileName: string): Buffer {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error("The population download is not a zip file.");
  let offset = zip.readUInt32LE(end + 16);
  for (let i = zip.readUInt16LE(end + 10); i > 0; i--) {
    const nameLength = zip.readUInt16LE(offset + 28);
    const name = zip.toString("utf8", offset + 46, offset + 46 + nameLength);
    if (name === fileName || name.endsWith(`/${fileName}`)) {
      const method = zip.readUInt16LE(offset + 10);
      const size = zip.readUInt32LE(offset + 20);
      const header = zip.readUInt32LE(offset + 42);
      const start = header + 30 + zip.readUInt16LE(header + 26) + zip.readUInt16LE(header + 28);
      const data = zip.subarray(start, start + size);
      if (method === 0) return data;
      if (method === 8) return inflateRawSync(data);
      throw new Error(`${fileName} uses an unsupported zip compression method (${method}).`);
    }
    offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  throw new Error(`${fileName} is not in the population download.`);
}

async function download(): Promise<Snapshot> {
  console.log("Downloading Boston's neighborhoods from Analyze Boston…");
  const [boundaries, populationZip] = await Promise.all([get(BOUNDARIES_URL), get(POPULATION_URL)]);
  const snapshot: Snapshot = {
    source:
      "Analyze Boston: Boston Neighborhood Boundaries (outlines) and Historical Boston Population Estimates " +
      "1950-2020, Neighborhood Level (population; the City Planning Department's 2020 estimates)",
    license: "Open Data Commons Public Domain Dedication and License (PDDL)",
    downloadedAt: new Date().toISOString(),
    neighborhoods: parseNeighborhoods(
      JSON.parse(boundaries.toString("utf8")),
      JSON.parse(unzipFile(populationZip, "nbhd2020.json").toString("utf8")),
    ),
  };
  mkdirSync(dirname(SNAPSHOT), { recursive: true });
  // One neighborhood per line keeps the file readable in diffs despite the long outlines.
  const { neighborhoods, ...header } = snapshot;
  const lines = neighborhoods.map((n) => `    ${JSON.stringify(n)}`).join(",\n");
  const top = JSON.stringify(header, null, 2).slice(0, -2);
  writeFileSync(SNAPSHOT, `${top},\n  "neighborhoods": [\n${lines}\n  ]\n}\n`);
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

function summarize({ neighborhoods }: Snapshot) {
  const counted = neighborhoods.filter((n) => n.population !== null);
  const total = counted.reduce((sum, n) => sum + n.population!, 0);
  const missing = neighborhoods.filter((n) => n.population === null).map((n) => n.name);
  console.log(`\n${neighborhoods.length} neighborhoods, ${counted.length} with a ${counted[0]?.populationYear} population (${total.toLocaleString("en-US")} in all)`);
  if (missing.length) console.log(`  No population figure (counted with a neighbor by the City): ${missing.join(", ")}`);
  console.log();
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
    const problems = describeProblems(checkTables(columns, NEIGHBORHOOD_COLUMNS), NEIGHBORHOOD_COLUMNS);
    if (problems.length) {
      for (const { message, hint } of problems) console.log(`  ✗ ${message}\n      → ${hint}`);
      console.log("\nRun the team's DDL first, then try again. Nothing was imported.");
      process.exitCode = 1;
      return;
    }

    const database = decodeURIComponent(new URL(config.databaseUrl).pathname.slice(1)) || "the database";
    const result = await importNeighborhoods(connection, snapshot.neighborhoods);
    console.log(`Imported into ${database}: ${result.added} added, ${result.changed} updated, ${result.unchanged} unchanged.`);
    const assigned = await assignNeighborhoods(connection);
    console.log(
      `Locations: ${assigned.inNeighborhood} in a neighborhood, ${assigned.outside} outside every outline ` +
        `(${assigned.changed} changed).`,
    );
  } finally {
    await connection.end();
  }
}

main().catch((error) => {
  console.error(`  ✗ ${explainDbError(error)}\n`);
  process.exitCode = 1;
});
