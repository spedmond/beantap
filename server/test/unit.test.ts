import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { burnPasswordCheck, hashPassword, verifyPassword } from "../src/auth/password.ts";
import { loadConfig } from "../src/config.ts";
import { connectionOptions, createDbPool } from "../src/db.ts";
import { isNearBoston, parseOrsRoute } from "../src/directions.ts";
import { parseNeighborhoods } from "../src/neighborhoods.ts";
import { parseOpeningHours, type DayHours } from "../src/openingHours.ts";
import { RateLimiter } from "../src/rateLimit.ts";
import { checkTables, describeProblems, type Column } from "../src/schema.ts";

describe("passwords", () => {
  it("verifies the right password and rejects others", async () => {
    const stored = await hashPassword("correct horse battery");
    assert.match(stored, /^scrypt\$16\$8\$2\$[\w-]{22}\$[\w-]{86}$/);
    assert.ok(stored.length < 255);
    assert.equal(await verifyPassword("correct horse battery", stored), true);
    assert.equal(await verifyPassword("correct horse batterY", stored), false);
  });

  it("salts every hash", async () => {
    assert.notEqual(await hashPassword("same password"), await hashPassword("same password"));
  });

  it("rejects malformed or dangerous stored values instead of throwing", async () => {
    for (const stored of ["", "plaintext", "scrypt$16$8$2$abc", "bcrypt$1$2$3$4$5", "scrypt$40$8$1$AAAA$AAAA"]) {
      assert.equal(await verifyPassword("anything", stored), false, stored);
    }
  });

  it("treats Unicode look-alikes the same (NFKC)", async () => {
    const stored = await hashPassword("ﬁsh-and-chips"); // "ﬁ" ligature
    assert.equal(await verifyPassword("fish-and-chips", stored), true);
  });

  it("burns time for unknown accounts without throwing", async () => {
    await burnPasswordCheck("whatever");
  });
});

describe("rate limiter", () => {
  it("allows up to the limit, then blocks until the window resets", () => {
    const limiter = new RateLimiter();
    const t = 1_000_000;
    for (let i = 0; i < 3; i++) assert.equal(limiter.hit("k", 3, 60, t), true);
    assert.equal(limiter.hit("k", 3, 60, t + 1000), false);
    assert.equal(limiter.hit("other", 3, 60, t + 1000), true);
    assert.equal(limiter.hit("k", 3, 60, t + 60_000), true);
  });
});

describe("config", () => {
  it("explains a missing DATABASE_URL", () => {
    assert.throws(() => loadConfig({}), /DATABASE_URL is not set/);
    assert.throws(() => loadConfig({ DATABASE_URL: "" }), /DATABASE_URL is not set/);
  });

  it("defaults the port and origin, and treats blank values as unset", () => {
    const config = loadConfig({ DATABASE_URL: "mysql://u:p@localhost/db", DATABASE_CA_FILE: "", PORT: "" });
    assert.equal(config.port, 3000);
    assert.equal(config.publicOrigin, "http://localhost:3000");
    assert.equal(config.databaseCaFile, undefined);
    assert.equal(config.trustProxy, false);
  });

  it("rejects an origin with a path or trailing slash", () => {
    assert.throws(() => loadConfig({ DATABASE_URL: "mysql://u@localhost/db", PUBLIC_ORIGIN: "https://x.com/" }), /PUBLIC_ORIGIN/);
  });

  it("resolves the certificate path from the server folder", () => {
    const config = loadConfig({ DATABASE_URL: "mysql://u@localhost/db", DATABASE_CA_FILE: "certs/rds.pem" });
    assert.match(config.databaseCaFile!, /\/server\/certs\/rds\.pem$/);
  });
});

describe("database pool", () => {
  const rds = "mysql://u:p@db.abc123.us-east-1.rds.amazonaws.com:3306/refillmap";

  it("refuses a remote database without a certificate bundle", () => {
    assert.throws(() => createDbPool(rds), /DATABASE_CA_FILE/);
  });

  it("verifies both the certificate chain and the hostname for remote databases", () => {
    const caFile = join(mkdtempSync(join(tmpdir(), "refillmap-ca-")), "ca.pem");
    writeFileSync(caFile, "-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n");
    const options = connectionOptions(rds, caFile);
    assert.deepEqual(
      { reject: (options.ssl as { rejectUnauthorized?: boolean }).rejectUnauthorized, verify: (options.ssl as { verifyIdentity?: boolean }).verifyIdentity },
      { reject: true, verify: true },
    );
    assert.equal(options.allowPublicKeyRetrieval, false);
    assert.equal(options.timezone, "Z");
  });

  it("refuses non-MySQL URLs", () => {
    assert.throws(() => createDbPool("postgres://u@localhost/db"), /mysql:\/\//);
  });
});

describe("table check", () => {
  const needed = { user: ["user_id", "email"], location: ["location_id", "name"], session: ["token_hash"] };
  const col = (table: string, column: string): Column => ({ table, column, maxLength: null });

  it("reports each table as ready, missing, misnamed or short of columns", () => {
    const columns = [col("user", "User_ID"), col("user", "email"), col("LOCATION", "location_id"), col("LOCATION", "name")];
    const checks = checkTables([...columns, col("session", "user_id")], needed);
    assert.deepEqual(checks, [
      { table: "user", status: "ok" }, // column names aren't case-sensitive in MySQL
      { table: "location", status: "wrong-case", actual: "LOCATION" },
      { table: "session", status: "missing-columns", missing: ["token_hash"] },
    ]);
    assert.deepEqual(checkTables([], { user: ["user_id"] }), [{ table: "user", status: "missing-table" }]);
  });

  it("explains why an uppercase table name is a problem", () => {
    const [problem] = describeProblems([{ table: "location", status: "wrong-case", actual: "LOCATION" }], needed);
    assert.equal(problem.message, "location: the table is named LOCATION");
    assert.match(problem.hint, /lowercase.*RDS/);
    assert.deepEqual(describeProblems([{ table: "user", status: "ok" }], needed), []);
  });
});

describe("neighborhood data", () => {
  it("joins outlines with population by name, as MultiPolygons rounded to 6 decimals", () => {
    const ring = [[-71.12345678, 42.3], [-71.1, 42.3], [-71.1, 42.31], [-71.12345678, 42.3]];
    const parsed = parseNeighborhoods(
      {
        features: [
          { properties: { name: "Roxbury" }, geometry: { type: "Polygon", coordinates: [ring] } },
          { properties: { name: "Bay Village" }, geometry: { type: "MultiPolygon", coordinates: [[ring], [ring]] } },
        ],
      },
      { Roxbury: { Info: { dataYear: 2020 }, Population: { Sex: { Sex_total_pop: 54_905.6 } } } },
    );
    assert.deepEqual(parsed.map((n) => [n.name, n.population, n.populationYear, n.boundary.coordinates.length]), [
      ["Bay Village", null, null, 2],
      ["Roxbury", 54_906, 2020, 1],
    ]);
    assert.equal(parsed[1].boundary.type, "MultiPolygon");
    assert.deepEqual(parsed[1].boundary.coordinates[0][0][0], [-71.123457, 42.3]);
  });
});

describe("opening hours", () => {
  // [day, open, close] per row, or "24h"; day 1 is Sunday.
  const brief = (raw: string) =>
    parseOpeningHours(raw)?.map((r: DayHours) => (r.is24h ? [r.day, "24h"] : [r.day, r.open, r.close]));

  it("reads the same hours every day", () => {
    assert.deepEqual(brief("06:00-23:30"), [1, 2, 3, 4, 5, 6, 7].map((d) => [d, "06:00:00", "23:30:00"]));
    assert.deepEqual(brief("24/7"), [1, 2, 3, 4, 5, 6, 7].map((d) => [d, "24h"]));
    assert.deepEqual(brief("00:00-24:00"), [1, 2, 3, 4, 5, 6, 7].map((d) => [d, "24h"]));
  });

  it("reads day ranges and lists; days not named are closed", () => {
    assert.deepEqual(brief("Mo-We 10:00-18:00; Th 12:00-20:00; Fr,Sa 09:00-17:00"), [
      [2, "10:00:00", "18:00:00"], [3, "10:00:00", "18:00:00"], [4, "10:00:00", "18:00:00"],
      [5, "12:00:00", "20:00:00"], [6, "09:00:00", "17:00:00"], [7, "09:00:00", "17:00:00"],
    ]);
  });

  it("lets later rules override earlier ones, and ignores holiday rules", () => {
    assert.deepEqual(brief("Mo-Su 08:00-20:00; Su off")?.map(([d]) => d), [2, 3, 4, 5, 6, 7]);
    assert.deepEqual(brief("Mo-Fr 08:00-17:00; PH off")?.map(([d]) => d), [2, 3, 4, 5, 6]);
  });

  it("wraps day ranges past Sunday and times past midnight", () => {
    assert.deepEqual(brief("Fr-Mo 18:00-26:00"), [
      [1, "18:00:00", "02:00:00"], [2, "18:00:00", "02:00:00"], [6, "18:00:00", "02:00:00"], [7, "18:00:00", "02:00:00"],
    ]);
  });

  it("gives up on hours the table can't hold exactly", () => {
    for (const raw of ["sunrise-sunset", "Apr-Oct 06:00-20:00", "Mo-Fr 08:00-12:00,13:00-17:00", '"by appointment"', "PH off", "Mo-Xx 08:00-10:00", "25:00-26:00"]) {
      assert.equal(parseOpeningHours(raw), null, raw);
    }
  });
});

describe("walking directions", () => {
  it("reads OpenRouteService's route: points, length, time and turn-by-turn steps", () => {
    const route = parseOrsRoute({
      features: [{
        geometry: { type: "LineString", coordinates: [[-71.0892001, 42.3398004], [-71.09, 42.34], [-71.0947, 42.3434]] },
        properties: {
          summary: { distance: 420.4, duration: 302.6 },
          segments: [{ steps: [{ instruction: "Head southwest", distance: 21 }, { instruction: "Arrive at Back Bay Fens", distance: 0 }] }],
        },
      }],
    });
    assert.deepEqual(route, {
      coordinates: [[-71.0892, 42.3398], [-71.09, 42.34], [-71.0947, 42.3434]],
      distance: 420.4,
      duration: 302.6,
      steps: [{ instruction: "Head southwest", distance: 21 }, { instruction: "Arrive at Back Bay Fens", distance: 0 }],
    });
  });

  it("returns null when there's no usable route", () => {
    assert.equal(parseOrsRoute({ features: [] }), null);
    assert.equal(parseOrsRoute({ features: [{ geometry: { type: "LineString", coordinates: [[1, 2]] } }] }), null);
    assert.equal(parseOrsRoute(null), null);
  });

  it("only starts routes in or near Boston", () => {
    assert.equal(isNearBoston(42.3398, -71.0892), true); // Northeastern
    assert.equal(isNearBoston(42.3736, -71.1097), true); // Cambridge, next door
    assert.equal(isNearBoston(40.7128, -74.006), false); // New York
  });
});
