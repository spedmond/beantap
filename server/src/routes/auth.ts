import { Hono, type Context } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import type { Pool } from "mysql2/promise";
import { z } from "zod";
import { burnPasswordCheck, hashPassword, verifyPassword } from "../auth/password.ts";
import { createSession, deleteSession, SESSION_DAYS } from "../auth/sessions.ts";
import { findTaken, findUserForLogin, insertUser, type User } from "../auth/users.ts";
import type { Config } from "../config.ts";
import { clientIp, jsonError, readJson, SESSION_COOKIE, type AppEnv } from "../http.ts";
import type { RateLimiter } from "../rateLimit.ts";

const Email = z
  .string({ error: "Enter your email address." })
  .trim()
  .toLowerCase()
  .pipe(z.email({ error: "Enter a valid email address." }).max(254, { error: "That email address is too long." }));

// "cookie" for the website (HttpOnly cookie, the token never reaches JavaScript);
// "token" for the iOS app (token in the response body, sent back as "Authorization: Bearer …").
const SessionMode = z.enum(["cookie", "token"]).default("cookie");

const Signup = z.object({
  username: z
    .string({ error: "Choose a username." })
    .trim()
    .regex(/^[A-Za-z0-9_.-]{3,30}$/, { error: "Usernames are 3–30 letters, numbers, dots, dashes or underscores." }),
  email: Email,
  password: z
    .string({ error: "Choose a password." })
    .min(8, { error: "Use at least 8 characters." })
    .max(128, { error: "Use at most 128 characters." }),
  session: SessionMode,
});

/** A username or an email address. */
const LoginName = z
  .string({ error: "Enter your username or email." })
  .trim()
  .min(1, { error: "Enter your username or email." })
  .max(254, { error: "That’s too long for a username or email." });

// `login` takes a username or an email; `email` still works for clients sent before usernames could log in.
const Login = z
  .object({
    login: LoginName.optional(),
    email: LoginName.optional(),
    password: z.string({ error: "Enter your password." }).min(1, { error: "Enter your password." }).max(128),
    session: SessionMode,
  })
  .refine((body) => body.login ?? body.email, { error: "Enter your username or email.", path: ["login"] });

const FIFTEEN_MINUTES = 15 * 60;
const ONE_HOUR = 60 * 60;

export function authRoutes({ db, config, limiter }: { db: Pool; config: Config; limiter: RateLimiter }) {
  const routes = new Hono<AppEnv>();
  const tooMany = (c: Context) => jsonError(c, 429, "Too many attempts. Try again in a few minutes.");

  async function startSession(c: Context, user: User, mode: "cookie" | "token", status: 200 | 201) {
    const { token, expiresAt } = await createSession(db, user.id);
    if (mode === "token") return c.json({ user, token, expiresAt }, status);
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      // Browsers accept Secure cookies on http://localhost; deployed sites must be https.
      secure: config.publicOrigin.startsWith("https://"),
      sameSite: "Lax",
      path: "/",
      maxAge: SESSION_DAYS * 86_400,
    });
    return c.json({ user }, status);
  }

  routes.post("/signup", async (c) => {
    const body = await readJson(c, Signup);
    if (body instanceof Response) return body;
    if (!limiter.hit(`signup:${clientIp(c, config.trustProxy)}`, 10, ONE_HOUR)) return tooMany(c);

    const taken = await findTaken(db, body.username, body.email);
    if (taken.email) {
      return jsonError(c, 409, "An account with this email already exists.", {
        fields: { email: ["An account with this email already exists."] },
      });
    }
    if (taken.username) {
      return jsonError(c, 409, "That username is taken.", { fields: { username: ["That username is taken."] } });
    }

    let user: User;
    try {
      user = await insertUser(db, { ...body, passwordHash: await hashPassword(body.password) });
    } catch (error) {
      // Two sign-ups racing for the same name: the unique key catches the second one.
      if ((error as { code?: string }).code === "ER_DUP_ENTRY") {
        return jsonError(c, 409, "That username or email was just taken.");
      }
      throw error;
    }
    return startSession(c, user, body.session, 201);
  });

  routes.post("/login", async (c) => {
    const body = await readJson(c, Login);
    if (body instanceof Response) return body;
    const login = (body.login ?? body.email)!;
    const ip = clientIp(c, config.trustProxy);
    if (!limiter.hit(`login:ip:${ip}`, 30, FIFTEEN_MINUTES) || !limiter.hit(`login:name:${login.toLowerCase()}`, 10, FIFTEEN_MINUTES)) {
      return tooMany(c);
    }

    const found = await findUserForLogin(db, login);
    if (!found) {
      await burnPasswordCheck(body.password);
      return jsonError(c, 401, "Incorrect username, email or password.");
    }
    if (!(await verifyPassword(body.password, found.passwordHash))) {
      return jsonError(c, 401, "Incorrect username, email or password.");
    }
    const { passwordHash: _, ...user } = found;
    return startSession(c, user, body.session, 200);
  });

  routes.post("/logout", async (c) => {
    const token = c.get("token");
    if (token) await deleteSession(db, token);
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.body(null, 204);
  });

  return routes;
}
