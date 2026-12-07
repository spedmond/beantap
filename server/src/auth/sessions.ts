import { createHash, randomBytes } from "node:crypto";
import type { Pool } from "mysql2/promise";
import * as sql from "../queries.ts";
import { toUser, type User } from "./users.ts";

// A session is a random token the client keeps (a cookie for the website, a stored string for
// the iOS app). The database keeps only the token's SHA-256, so the session table can't be used
// to sign in. Logging out deletes the row.

export const SESSION_DAYS = 30;
const DAY_MS = 86_400_000;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes in base64url

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function createSession(db: Pool, userId: number, now = new Date()) {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + SESSION_DAYS * DAY_MS);
  // Tidy this user's expired sessions while we're here.
  await db.execute(sql.DELETE_EXPIRED_SESSIONS, [userId, now]);
  await db.execute(sql.INSERT_SESSION, [hashToken(token), userId, now, expiresAt]);
  return { token, expiresAt };
}

/** The user a token belongs to, or null if it's malformed, unknown or expired. */
export async function findSessionUser(db: Pool, token: string, now = new Date()): Promise<User | null> {
  if (!TOKEN_PATTERN.test(token)) return null;
  const [rows] = await db.execute<Parameters<typeof toUser>[0][]>(sql.USER_BY_SESSION, [hashToken(token), now]);
  return rows[0] ? toUser(rows[0]) : null;
}

export async function deleteSession(db: Pool, token: string): Promise<void> {
  if (!TOKEN_PATTERN.test(token)) return;
  await db.execute(sql.DELETE_SESSION, [hashToken(token)]);
}
