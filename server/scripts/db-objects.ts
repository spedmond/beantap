// npm run db:objects: brings the database in DATABASE_URL up to server/sql/: adds the columns and
// tables in schema-changes.sql that are missing, then creates or updates the views and triggers. Run it after
// the team's BeanTap.sql, and again whenever those files change.
import mysql, { type RowDataPacket } from "mysql2/promise";
import { loadConfig, loadEnvFile } from "../src/config.ts";
import { connectionOptions } from "../src/db.ts";
import * as sql from "../src/queries.ts";
import { addedColumn, describeStatement, readStatements } from "../src/sqlFiles.ts";

loadEnvFile();
const config = loadConfig();
const connection = await mysql.createConnection(connectionOptions(config.databaseUrl, config.databaseCaFile));
let problems = 0;

try {
  console.log("\nschema-changes.sql");
  for (const statement of readStatements("schema-changes.sql")) {
    const added = addedColumn(statement);
    const name = added ? `${added.table}.${added.column}` : describeStatement(statement) ?? statement.split("\n")[0];
    if (added) {
      const [[row]] = await connection.query<RowDataPacket[]>(sql.COLUMN_EXISTS, [added.table, added.column]);
      if (Number(row.n) > 0) {
        console.log(`  ✓ ${name} (already there)`);
        continue;
      }
    }
    try {
      await connection.query(statement);
      console.log(added ? `  ✓ ${name} added` : `  ✓ ${name}`); // CREATE TABLE IF NOT EXISTS: made now, or already there
    } catch (error) {
      problems++;
      console.log(`  ✗ ${name}: ${(error as Error).message}`);
    }
  }

  for (const file of ["views.sql", "triggers.sql"] as const) {
    console.log(`\n${file}`);
    for (const statement of readStatements(file)) {
      const what = describeStatement(statement);
      try {
        await connection.query(statement);
        if (what) console.log(`  ✓ ${what}`);
      } catch (error) {
        problems++;
        const { errno, message } = error as { errno?: number; message: string };
        console.log(`  ✗ ${what ?? statement.split("\n")[0]}: ${message}`);
        if (errno === 1419) {
          console.log(
            "      → MySQL won't create triggers while binary logging is on unless log_bin_trust_function_creators is 1.\n" +
              "        On RDS: set it to 1 in a custom DB parameter group, attach the group, reboot, and run this again\n" +
              "        (server/README.md, \"Connect to AWS RDS\").",
          );
          break; // the other triggers fail the same way
        }
      }
    }
  }
} finally {
  await connection.end();
}
console.log(problems ? `\n${problems} problem(s).` : "\nAll views and triggers are in place.");
process.exit(problems ? 1 : 0);
