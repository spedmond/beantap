// Runs the .sql files in server/sql/ (views and triggers) one statement at a time. They use the
// mysql command line's DELIMITER lines, so the team can also paste them into MySQL Workbench.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The files in server/sql/: changes to the team's tables, then the views and triggers on them. */
export type SqlFile = "schema-changes.sql" | "views.sql" | "triggers.sql";

/** server/sql/<name>. */
export const sqlFile = (name: SqlFile) => fileURLToPath(new URL(`../sql/${name}`, import.meta.url));

/**
 * The statements in a .sql file. A DELIMITER line changes what ends a statement (so a trigger's
 * BEGIN … END can hold semicolons); comment-only chunks are dropped.
 */
export function splitSql(text: string): string[] {
  const statements: string[] = [];
  let delimiter = ";";
  let current: string[] = [];
  const finish = () => {
    const statement = current.join("\n").trim();
    if (statement.split("\n").some((line) => line.trim() && !line.trim().startsWith("--"))) statements.push(statement);
    current = [];
  };
  for (const line of text.split("\n")) {
    const set = /^\s*DELIMITER\s+(\S+)\s*$/i.exec(line);
    if (set) {
      finish();
      delimiter = set[1];
      continue;
    }
    if (line.trimEnd().endsWith(delimiter)) {
      current.push(line.trimEnd().slice(0, -delimiter.length));
      finish();
    } else {
      current.push(line);
    }
  }
  finish();
  return statements;
}

/** For "ALTER TABLE t ADD COLUMN c …": the table and column it adds, to skip it when it's already there. */
export function addedColumn(statement: string): { table: string; column: string } | null {
  const match = /ALTER\s+TABLE\s+`?(\w+)`?\s+ADD\s+COLUMN\s+`?(\w+)`?/i.exec(statement);
  return match ? { table: match[1], column: match[2] } : null;
}

/** "view active_station", "trigger location_before_insert", "table submission_hours": what a statement creates, if anything. */
export function describeStatement(statement: string): string | null {
  const match = /CREATE\s+(?:OR\s+REPLACE\s+)?(VIEW|TRIGGER|TABLE)\s+(?:IF\s+NOT\s+EXISTS\s+)?`?(\w+)`?/i.exec(statement);
  return match ? `${match[1].toLowerCase()} ${match[2]}` : null;
}

export const readStatements = (name: SqlFile) => splitSql(readFileSync(sqlFile(name), "utf8"));
