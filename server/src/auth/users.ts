import type { Connection, Pool, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import * as sql from "../queries.ts";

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

export function toUser(row: UserRow): User {
  return { id: row.user_id, username: row.username, email: row.email, role: row.role, createdAt: row.created_at };
}

/** The account a login name belongs to: an email (any case) or a username. */
export async function findUserForLogin(db: Pool, login: string): Promise<(User & { passwordHash: string }) | null> {
  const [rows] = await db.execute<UserWithHashRow[]>(sql.USER_WITH_PASSWORD_BY_LOGIN, [login.toLowerCase(), login]);
  return rows[0] ? { ...toUser(rows[0]), passwordHash: rows[0].password_hash } : null;
}

/** Which of these are already used by an account. Matching follows the column collation (case-insensitive). */
export async function findTaken(db: Pool, username: string, email: string) {
  const [rows] = await db.execute<RowDataPacket[]>(sql.USERNAME_OR_EMAIL_TAKEN, [username, email, username, email]);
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
  const [result] = await db.execute<ResultSetHeader>(sql.INSERT_USER, [input.username, input.email, input.passwordHash, createdAt]);
  return { id: result.insertId, username: input.username, email: input.email, role: "user", createdAt };
}

/** Gives an existing account a role (admin, moderator or user). Null if no account has that email. */
export async function setRole(db: Pool | Connection, email: string, role: Role): Promise<User | null> {
  const normalized = email.trim().toLowerCase(); // emails are stored lowercase
  await db.execute(sql.SET_USER_ROLE, [role, normalized]);
  const [rows] = await db.execute<UserRow[]>(sql.USER_BY_EMAIL, [normalized]);
  return rows[0] ? toUser(rows[0]) : null;
}
