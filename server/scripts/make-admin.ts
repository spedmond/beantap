// npm run make-admin: gives an existing account a role, in the database in server/.env.
//
//   npm run make-admin -- someone@example.com                 make them an admin
//   npm run make-admin -- someone@example.com --role moderator
//   npm run make-admin -- someone@example.com --role user     take it away again
//
// The account must exist first: sign up on the site. The change applies on the person's next page load.
import { parseArgs } from "node:util";
import mysql from "mysql2/promise";
import { setRole, type Role } from "../src/auth/users.ts";
import { loadConfig, loadEnvFile } from "../src/config.ts";
import { connectionOptions } from "../src/db.ts";
import { explainDbError } from "../src/dbErrors.ts";

const ROLES: Role[] = ["admin", "moderator", "user"];

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { role: { type: "string", default: "admin" } } });
  const [email] = positionals;
  const role = values.role as Role;
  if (!email?.includes("@") || positionals.length !== 1 || !ROLES.includes(role)) {
    console.error("Usage: npm run make-admin -- <email> [--role admin|moderator|user]");
    process.exitCode = 1;
    return;
  }

  loadEnvFile();
  const config = loadConfig();
  const connection = await mysql.createConnection({
    ...connectionOptions(config.databaseUrl, config.databaseCaFile),
    connectTimeout: 10_000,
  });
  try {
    const user = await setRole(connection, email, role);
    if (!user) {
      console.error(`  ✗ No account uses ${email}. Sign up on the site with that email first.`);
      process.exitCode = 1;
      return;
    }
    const database = decodeURIComponent(new URL(config.databaseUrl).pathname.slice(1)) || "the database";
    const label = { admin: "an admin", moderator: "a moderator", user: "a regular user" }[role];
    console.log(`  ✓ ${user.username} (${user.email}) is now ${label} in ${database}.`);
  } finally {
    await connection.end();
  }
}

main().catch((error) => {
  console.error(`  ✗ ${explainDbError(error)}\n`);
  process.exitCode = 1;
});
