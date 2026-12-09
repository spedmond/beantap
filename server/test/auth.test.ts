// Accounts and sessions against a real MySQL. Skipped unless TEST_DATABASE_URL is set.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { createApp } from "../src/app.ts";
import { createSession, findSessionUser, hashToken } from "../src/auth/sessions.ts";
import { setRole } from "../src/auth/users.ts";
import { cookieFrom, ORIGIN, postJson, resetTestDatabase, TEST_DATABASE_URL, testConfig } from "./helpers.ts";

const skip = TEST_DATABASE_URL ? false : "set TEST_DATABASE_URL to run the database tests";

type AuthBody = { user: { id: number; username: string; email: string; role: string }; token?: string; expiresAt?: string };

describe("accounts and sessions", { skip }, () => {
  let db: Pool;
  let app: ReturnType<typeof createApp>;
  const me = (headers: Record<string, string>) => app.request(`${ORIGIN}/api/me`, { headers });
  const alice = { username: "alice", email: "Alice@Example.com", password: "refill-every-day" };

  before(async () => {
    db = await resetTestDatabase();
    app = createApp({ db, config: testConfig });
  });
  after(() => db?.end());

  it("signs up with a cookie session that /api/me recognizes", async () => {
    const res = await postJson(app, "/api/auth/signup", alice);
    assert.equal(res.status, 201);
    const body = (await res.json()) as AuthBody;
    assert.equal(body.user.username, "alice");
    assert.equal(body.user.email, "alice@example.com"); // stored lowercase
    assert.equal(body.user.role, "user");
    assert.equal(body.token, undefined, "website sessions never expose the token to JavaScript");
    assert.ok(!JSON.stringify(body).includes("password"), "no password or hash in the response");

    const cookie = res.headers.get("set-cookie")!;
    assert.match(cookie, /^refillmap_session=[\w-]{43};/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);
    assert.match(cookie, /Max-Age=2592000/);
    assert.doesNotMatch(cookie, /Secure/); // http://localhost; https origins get Secure

    const who = await me({ cookie: cookieFrom(res) });
    assert.equal(who.status, 200);
    assert.deepEqual(await who.json(), body, "signup returns exactly what later reads return");
  });

  it("stores a scrypt hash, never the password", async () => {
    const [rows] = await db.query<RowDataPacket[]>("SELECT password_hash FROM `user` WHERE username = 'alice'");
    assert.match(rows[0].password_hash, /^scrypt\$/);
    assert.ok(!rows[0].password_hash.includes(alice.password));
  });

  it("rejects a taken email in any capitalization, then a taken username", async () => {
    const email = await postJson(app, "/api/auth/signup", { ...alice, username: "alice2", email: "ALICE@example.COM" });
    assert.equal(email.status, 409);
    assert.ok(((await email.json()) as { fields: object }).fields.hasOwnProperty("email"));

    const name = await postJson(app, "/api/auth/signup", { ...alice, username: "ALICE", email: "other@example.com" });
    assert.equal(name.status, 409);
    assert.ok(((await name.json()) as { fields: object }).fields.hasOwnProperty("username"));
  });

  it("logs in with a token for the iOS app, used as a Bearer header", async () => {
    const res = await postJson(app, "/api/auth/login", { email: "alice@example.com", password: alice.password, session: "token" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("set-cookie"), null, "token sessions don't set a cookie");
    const body = (await res.json()) as AuthBody;
    assert.match(body.token!, /^[\w-]{43}$/);
    const days = (Date.parse(body.expiresAt!) - Date.now()) / 86_400_000;
    assert.ok(days > 29.9 && days <= 30, `expires in ${days} days`);

    assert.equal((await me({ authorization: `Bearer ${body.token}` })).status, 200);
  });

  it("logs in with the username instead of the email, in any case", async () => {
    const res = await postJson(app, "/api/auth/login", { login: "ALICE", password: alice.password });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as AuthBody).user.email, "alice@example.com");
    assert.equal((await postJson(app, "/api/auth/login", { login: " Alice@Example.com ", password: alice.password })).status, 200);
    assert.equal((await postJson(app, "/api/auth/login", { password: alice.password })).status, 400);
  });

  it("gives the same answer for a wrong password and an unknown email", async () => {
    const wrong = await postJson(app, "/api/auth/login", { email: "alice@example.com", password: "nope-nope" });
    const unknown = await postJson(app, "/api/auth/login", { email: "nobody@example.com", password: "nope-nope" });
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    assert.deepEqual(await wrong.json(), await unknown.json());
  });

  it("logs out: a Bearer token stops working", async () => {
    const login = (await (await postJson(app, "/api/auth/login", { ...alice, session: "token" })).json()) as AuthBody;
    const auth = { authorization: `Bearer ${login.token}` };
    const out = await postJson(app, "/api/auth/logout", {}, auth);
    assert.equal(out.status, 204);
    assert.equal((await me(auth)).status, 401);
  });

  it("logs out: a cookie session is deleted and the cookie cleared", async () => {
    const cookie = cookieFrom(await postJson(app, "/api/auth/login", alice));
    const out = await postJson(app, "/api/auth/logout", {}, { cookie, origin: ORIGIN });
    assert.equal(out.status, 204);
    assert.match(out.headers.get("set-cookie")!, /Max-Age=0/);
    assert.equal((await me({ cookie })).status, 401);
  });

  it("blocks a cross-site logout that rides the cookie", async () => {
    const cookie = cookieFrom(await postJson(app, "/api/auth/login", alice));
    const res = await postJson(app, "/api/auth/logout", {}, { cookie, origin: "https://evil.example" });
    assert.equal(res.status, 403);
    assert.equal((await me({ cookie })).status, 200, "session still valid");
  });

  it("ignores expired sessions", async () => {
    const token = "e".repeat(43);
    const [[row]] = await db.query<RowDataPacket[]>("SELECT user_id FROM `user` WHERE username = 'alice'");
    await db.execute("INSERT INTO `session` (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [
      hashToken(token),
      row.user_id,
      new Date(Date.now() - 2 * 86_400_000),
      new Date(Date.now() - 1000),
    ]);
    assert.equal((await me({ authorization: `Bearer ${token}` })).status, 401);
  });

  it("stores session times in UTC, whatever the computer's time zone", async () => {
    const [[row]] = await db.query<RowDataPacket[]>("SELECT user_id FROM `user` WHERE username = 'alice'");
    const now = new Date("2030-01-01T12:00:00Z");
    const { token, expiresAt } = await createSession(db, row.user_id, now);
    assert.equal(expiresAt.toISOString(), "2030-01-31T12:00:00.000Z");

    const [[stored]] = await db.execute<RowDataPacket[]>(
      "SELECT DATE_FORMAT(expires_at, '%Y-%m-%d %H:%i:%s') AS expires FROM `session` WHERE token_hash = ?",
      [hashToken(token)],
    );
    assert.equal(stored.expires, "2030-01-31 12:00:00");

    assert.notEqual(await findSessionUser(db, token, new Date("2030-01-31T11:59:59Z")), null);
    assert.equal(await findSessionUser(db, token, new Date("2030-01-31T12:00:01Z")), null);
  });

  it("deletes a user's sessions with the account (ON DELETE CASCADE)", async () => {
    const res = await postJson(app, "/api/auth/signup", { username: "bob", email: "bob@example.com", password: "bob-password", session: "token" });
    const { user } = (await res.json()) as AuthBody;
    await db.execute("DELETE FROM `user` WHERE user_id = ?", [user.id]);
    const [[count]] = await db.execute<RowDataPacket[]>("SELECT COUNT(*) AS n FROM `session` WHERE user_id = ?", [user.id]);
    assert.equal(count.n, 0);
  });

  it("limits repeated login attempts for one email", async () => {
    const fresh = createApp({ db, config: testConfig });
    for (let i = 0; i < 10; i++) {
      assert.equal((await postJson(fresh, "/api/auth/login", { email: "carol@example.com", password: "guess-" + i })).status, 401);
    }
    assert.equal((await postJson(fresh, "/api/auth/login", { email: "carol@example.com", password: "guess-x" })).status, 429);
  });

  it("reports the database as up", async () => {
    const res = await app.request(`${ORIGIN}/api/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ok", database: "up" });
  });
});

describe("roles", { skip }, () => {
  let db: Pool;
  let app: ReturnType<typeof createApp>;
  before(async () => {
    db = await resetTestDatabase();
    app = createApp({ db, config: testConfig });
  });
  after(async () => {
    await db?.end();
  });

  it("makes an account an admin, and the site sees it on the next /api/me", async () => {
    const res = await postJson(app, "/api/auth/signup", { username: "eddie", email: "eddie@example.com", password: "long enough pw" });
    const cookie = cookieFrom(res);
    assert.equal((await setRole(db, " Eddie@Example.com ", "admin"))?.role, "admin");
    const me = await app.request(`${ORIGIN}/api/me`, { headers: { cookie } });
    assert.equal(((await me.json()) as { user: { role: string } }).user.role, "admin");
    assert.equal((await setRole(db, "eddie@example.com", "user"))?.role, "user");
  });

  it("says when no account has that email", async () => {
    assert.equal(await setRole(db, "nobody@example.com", "admin"), null);
  });
});

