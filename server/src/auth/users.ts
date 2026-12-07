import type { Connection, Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";

export type Role = "user" | "moderator" | "admin";

/** What the API returns about a user. Never includes the password hash. */
export type User = {
  id: number;
  username: string;
  email: string;
  role: Role;
  createdAt: Date;
};

interface UserRow extends RowDataPacket {
  user_id: number;
  username: string;
  email: string;
  role: Role;
  created_at: Date;
}

interface UserWithHashRow extends UserRow {
  password_hash: string;
}

export const USER_COLUMNS = "u.user_id, u.username, u.email, u.role, u.created_at";

export function toUser(row: UserRow): User {
  return { id: row.user_id, username: row.username, email: row.email, role: row.role, createdAt: row.created_at };
}

export async function findUserByEmail(db: Pool, email: string): Promise<(User & { passwordHash: string }) | null> {
  const [rows] = await db.execute<UserWithHashRow[]>(
    `SELECT ${USER_COLUMNS}, u.password_hash FROM \`user\` u WHERE u.email = ? LIMIT 1`,
    [email],
  );
  return rows[0] ? { ...toUser(rows[0]), passwordHash: rows[0].password_hash } : null;
}

/** Which of these are already used by an account. Matching follows the column collation (case-insensitive). */
export async function findTaken(db: Pool, username: string, email: string) {
  const [rows] = await db.execute<RowDataPacket[]>(
    "SELECT (username = ?) AS username_taken, (email = ?) AS email_taken FROM `user` WHERE username = ? OR email = ?",
    [username, email, username, email],
  );
  return {
    username: rows.some((row) => row.username_taken === 1),
    email: rows.some((row) => row.email_taken === 1),
  };
}

export async function insertUser(
  db: Pool,
  input: { username: string; email: string; passwordHash: string },
  now = new Date(),
): Promise<User> {
  // DATETIME keeps whole seconds (and MySQL rounds, not truncates), so drop the milliseconds
  // first. The response then matches what later reads return.
  const createdAt = new Date(Math.floor(now.getTime() / 1000) * 1000);
  const [result] = await db.execute<ResultSetHeader>(
    "INSERT INTO `user` (username, email, password_hash, role, created_at) VALUES (?, ?, ?, 'user', ?)",
    [input.username, input.email, input.passwordHash, createdAt],
  );
  return { id: result.insertId, username: input.username, email: input.email, role: "user", createdAt };
}

/** Gives an existing account a role (admin, moderator or user). Null if no account has that email. */
export async function setRole(db: Pool | Connection, email: string, role: Role): Promise<User | null> {
  const normalized = email.trim().toLowerCase(); // emails are stored lowercase
  await db.execute("UPDATE `user` SET role = ? WHERE email = ?", [role, normalized]);
  const [rows] = await db.execute<UserRow[]>(`SELECT ${USER_COLUMNS} FROM \`user\` u WHERE u.email = ? LIMIT 1`, [normalized]);
  return rows[0] ? toUser(rows[0]) : null;
}
