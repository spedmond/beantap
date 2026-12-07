// Compares the database's tables with the columns the API needs. Used by db:check and import:osm.
import type { Connection, Pool, RowDataPacket } from "mysql2/promise";
import * as sql from "./queries.ts";

export type Column = { table: string; column: string; maxLength: number | null };

export async function readColumns(db: Pool | Connection): Promise<Column[]> {
  const [rows] = await db.query<RowDataPacket[]>(sql.TABLE_COLUMNS);
  return rows.map((row) => ({ table: row.t, column: row.c, maxLength: row.len === null ? null : Number(row.len) }));
}

export type TableCheck =
  | { table: string; status: "ok" }
  | { table: string; status: "missing-table" }
  | { table: string; status: "wrong-case"; actual: string }
  | { table: string; status: "missing-columns"; missing: string[] };

/** `needed` maps lowercase table names to the columns the API uses in them. */
export function checkTables(columns: Column[], needed: Record<string, string[]>): TableCheck[] {
  return Object.entries(needed).map(([table, wanted]): TableCheck => {
    const present = new Set(columns.filter((c) => c.table === table).map((c) => c.column.toLowerCase()));
    if (present.size === 0) {
      // macOS finds `LOCATION` when asked for `location`; Linux, and so RDS, doesn't.
      const actual = columns.find((c) => c.table.toLowerCase() === table)?.table;
      return actual ? { table, status: "wrong-case", actual } : { table, status: "missing-table" };
    }
    const missing = wanted.filter((column) => !present.has(column));
    return missing.length ? { table, status: "missing-columns", missing } : { table, status: "ok" };
  });
}

/** One line per problem with a hint, or an empty list when every table is ready. */
export function describeProblems(checks: TableCheck[], needed: Record<string, string[]>) {
  return checks.flatMap((check) => {
    switch (check.status) {
      case "ok":
        return [];
      case "missing-table":
        return [{ message: `${check.table}: not created yet`, hint: `Needs columns: ${needed[check.table].join(", ")}` }];
      case "wrong-case":
        return [{
          message: `${check.table}: the table is named ${check.actual}`,
          hint: `Use lowercase table names in the DDL. MySQL on Linux (including RDS) treats table names as case-sensitive, so queries for \`${check.table}\` would fail there.`,
        }];
      case "missing-columns":
        return [{ message: `${check.table}: missing ${check.missing.join(", ")}`, hint: "Add these columns, or tell Eddie the new names." }];
    }
  });
}
