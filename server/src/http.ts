import type { HttpBindings } from "@hono/node-server";
import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import type { Pool } from "mysql2/promise";
import { findSessionUser } from "./auth/sessions.ts";
import type { User } from "./auth/users.ts";

export type AppEnv = {
  Bindings: HttpBindings;
  Variables: { user: User | null; token: string | null };
};

export const SESSION_COOKIE = "refillmap_session";

export function jsonError(c: Context, status: ContentfulStatusCode, message: string, extra: object = {}) {
  return c.json({ error: message, ...extra }, status);
}

/** Parses and validates a JSON body. Returns the data, or an error response to send back. */
export async function readJson<T extends z.ZodType>(c: Context, schema: T): Promise<z.output<T> | Response> {
  if (!c.req.header("content-type")?.toLowerCase().startsWith("application/json")) {
    return jsonError(c, 415, "Send the request body as JSON (Content-Type: application/json).");
  }
  const raw: unknown = await c.req.json().catch(() => undefined);
  if (raw === undefined) return jsonError(c, 400, "The request body isn't valid JSON.");
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return jsonError(c, 400, parsed.error.issues[0]?.message ?? "Invalid request.", {
      fields: z.flattenError(parsed.error).fieldErrors,
    });
  }
  return parsed.data;
}

/** The session token: "Authorization: Bearer …" (iOS app) or the session cookie (website). */
export function requestToken(c: Context): string | null {
  const header = c.req.header("authorization");
  if (header) return /^Bearer\s+(\S+)$/i.exec(header)?.[1] ?? null;
  return getCookie(c, SESSION_COOKIE) ?? null;
}

export function clientIp(c: Context<AppEnv>, trustProxy: boolean): string {
  if (trustProxy) {
    // A proxy appends the address it saw, so the last entry is the one a client can't fake.
    const forwarded = c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim();
    if (forwarded) return forwarded;
  }
  return c.env?.incoming?.socket?.remoteAddress ?? "unknown";
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Blocks requests that change data when a browser says they come from another site. The iOS
 * app and curl send no Origin header and authenticate with a Bearer token, which other sites
 * can't make a browser send, so they pass.
 */
export function originCheck(publicOrigin: string): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const origin = c.req.header("origin");
    if (!SAFE_METHODS.has(c.req.method) && origin && origin !== publicOrigin && origin !== new URL(c.req.url).origin) {
      return jsonError(c, 403, "Cross-site request blocked.");
    }
    await next();
  };
}

/** Looks up the signed-in user once per request; routes read it with c.get("user"). */
export function loadUser(db: Pool): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const token = requestToken(c);
    c.set("token", token);
    c.set("user", token ? await findSessionUser(db, token) : null);
    await next();
  };
}

export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get("user")) return jsonError(c, 401, "Sign in first.");
  await next();
};

/** Moderators and admins only. (An admin's "normal view" on the site changes what it shows, not this.) */
export const requireStaff: MiddlewareHandler<AppEnv> = async (c, next) => {
  const user = c.get("user");
  if (!user) return jsonError(c, 401, "Sign in first.");
  if (user.role !== "moderator" && user.role !== "admin") return jsonError(c, 403, "Only moderators and admins can do that.");
  await next();
};
