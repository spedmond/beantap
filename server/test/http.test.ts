// HTTP behaviour that doesn't need a database: static files, request checks, headers.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { createApp } from "../src/app.ts";
import { createDbPool } from "../src/db.ts";
import { ORIGIN, postJson, testConfig } from "./helpers.ts";

// Nothing listens on port 1, so any query fails fast. Tests here must not reach the database,
// except the health check, which should report it as down.
const deadDb = createDbPool("mysql://nobody:none@127.0.0.1:1/none");
after(() => deadDb.end());

const site = mkdtempSync(join(tmpdir(), "refillmap-site-"));
writeFileSync(join(site, "index.html"), "<!doctype html><title>Site</title>");
writeFileSync(join(site, "app.js"), "console.log('hi')");
writeFileSync(join(site, "app.ts"), "secret source");
writeFileSync(join(site, ".env"), "DATABASE_URL=secret");
writeFileSync(join(site, "README.md"), "notes");

const app = createApp({ db: deadDb, config: testConfig, frontendDir: site });
const get = (path: string, init?: RequestInit) => app.request(`${ORIGIN}${path}`, init);

describe("static files", () => {
  it("serves index.html at / and front-end assets", async () => {
    const home = await get("/");
    assert.equal(home.status, 200);
    assert.equal(home.headers.get("content-type"), "text/html; charset=utf-8");
    assert.match(await home.text(), /<title>Site<\/title>/);

    const script = await get("/app.js");
    assert.equal(script.status, 200);
    assert.equal(script.headers.get("content-type"), "text/javascript; charset=utf-8");
  });

  it("answers HEAD requests", async () => {
    const res = await get("/app.js", { method: "HEAD" });
    assert.equal(res.status, 200);
  });

  it("never serves secrets, sources, docs or anything outside the folder", async () => {
    for (const path of ["/.env", "/app.ts", "/README.md", "/server/package.json", "/../etc/passwd", "/%2e%2e%2fetc%2fpasswd", "/missing.js"]) {
      assert.equal((await get(path)).status, 404, path);
    }
  });

  it("serves the map library and font from node_modules, and nothing else from there", async () => {
    for (const [path, type] of [
      ["/vendor/maplibre-gl.mjs", "text/javascript; charset=utf-8"],
      ["/vendor/maplibre-gl-worker.mjs", "text/javascript; charset=utf-8"],
      ["/vendor/maplibre-gl.css", "text/css; charset=utf-8"],
      ["/vendor/plus-jakarta-sans-latin.woff2", "font/woff2"],
      ["/vendor/plus-jakarta-sans-latin-ext.woff2", "font/woff2"],
    ]) {
      const res = await get(path);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get("content-type"), type, path);
      assert.ok((await res.arrayBuffer()).byteLength > 10_000, path);
    }
    for (const path of ["/vendor/maplibre-gl.d.ts", "/vendor/../package.json", "/vendor/%2e%2e/package.json", "/vendor/hono/package.json"]) {
      assert.equal((await get(path)).status, 404, path);
    }
  });

  it("serves the real web app from the repo root", async () => {
    const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
    const real = createApp({ db: deadDb, config: testConfig, frontendDir: repoRoot });
    const res = await real.request(`${ORIGIN}/`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /RefillMap/);
    assert.equal((await real.request(`${ORIGIN}/.env`)).status, 404);
  });
});

describe("API request checks", () => {
  it("returns JSON 404s for unknown API paths", async () => {
    const res = await get("/api/nope");
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: "Not found." });
  });

  it("blocks cross-site writes but allows same-site and native clients", async () => {
    const evil = await postJson(app, "/api/auth/login", {}, { origin: "https://evil.example" });
    assert.equal(evil.status, 403);
    // Same-site and no-Origin requests get past the check (and then fail validation, not the origin check).
    assert.equal((await postJson(app, "/api/auth/login", {}, { origin: ORIGIN })).status, 400);
    assert.equal((await postJson(app, "/api/auth/login", {})).status, 400);
  });

  it("requires JSON bodies", async () => {
    const res = await app.request(`${ORIGIN}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "email=a&password=b",
    });
    assert.equal(res.status, 415);
  });

  it("rejects broken JSON and explains invalid fields", async () => {
    const broken = await app.request(`${ORIGIN}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    assert.equal(broken.status, 400);

    const res = await postJson(app, "/api/auth/signup", { username: "a", email: "not-an-email", password: "short" });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: string; fields: Record<string, string[]> };
    assert.deepEqual(Object.keys(body.fields).sort(), ["email", "password", "username"]);
    assert.equal(body.fields.password[0], "Use at least 8 characters.");
  });

  it("rejects oversized bodies", async () => {
    const res = await postJson(app, "/api/auth/login", { email: "a@b.co", password: "x".repeat(70_000) });
    assert.equal(res.status, 413);
  });

  it("requires sign-in for /api/me", async () => {
    assert.equal((await get("/api/me")).status, 401);
    // A malformed token is rejected without a database lookup.
    assert.equal((await get("/api/me", { headers: { authorization: "Bearer not-a-token" } })).status, 401);
  });

  it("marks API responses uncacheable and sets security headers", async () => {
    const res = await get("/api/me");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("x-frame-options"), "SAMEORIGIN");
  });

  it("reports the database as down when it's unreachable", async () => {
    const res = await get("/api/health");
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { status: "degraded", database: "down" });
  });
});

describe("directions without a routing key", () => {
  it("says directions aren't set up, so the site can link to Google Maps instead", async () => {
    const app = createApp({ db: deadDb, config: testConfig });
    const res = await app.request(`${ORIGIN}/api/directions?from=42.34,-71.09&to=1`);
    assert.equal(res.status, 503);
    assert.equal(((await res.json()) as { reason: string }).reason, "not_configured");
  });
});

