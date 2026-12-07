import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Handler } from "hono";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
};

// Only files directly in the frontend folder, with a listed extension, and never dotfiles.
// That keeps .env, the TypeScript sources, README and everything under server/ private.
const SERVABLE = /^\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

// Browser libraries installed with npm, served from our own server rather than a third-party CDN.
// Only these exact files; nothing else under node_modules is reachable.
const VENDOR: Record<string, string> = {
  "/vendor/maplibre-gl.mjs": "maplibre-gl/dist/maplibre-gl.mjs",
  "/vendor/maplibre-gl-worker.mjs": "maplibre-gl/dist/maplibre-gl-worker.mjs", // loaded by maplibre-gl.mjs
  "/vendor/maplibre-gl.css": "maplibre-gl/dist/maplibre-gl.css",
  // Plus Jakarta Sans (SIL Open Font License), one variable-weight file per character set.
  "/vendor/plus-jakarta-sans-latin.woff2": "@fontsource-variable/plus-jakarta-sans/files/plus-jakarta-sans-latin-wght-normal.woff2",
  "/vendor/plus-jakarta-sans-latin-ext.woff2": "@fontsource-variable/plus-jakarta-sans/files/plus-jakarta-sans-latin-ext-wght-normal.woff2",
};
const nodeModules = fileURLToPath(new URL("../node_modules/", import.meta.url));

export function serveVendor(): Handler {
  return async (c) => {
    const file = VENDOR[c.req.path];
    if (!file) return c.notFound();
    // The version is pinned in package-lock.json, so an hour of caching is safe.
    return c.body(await readFile(join(nodeModules, file)), 200, {
      "Content-Type": CONTENT_TYPES[extname(file)],
      "Cache-Control": "public, max-age=3600",
    });
  };
}

/** Serves the web app (index.html, app.js, styles.css, …) from the repo root. */
export function serveFrontend(rootDir: string): Handler {
  return async (c) => {
    const path = c.req.path === "/" ? "/index.html" : c.req.path;
    const type = CONTENT_TYPES[extname(path)];
    if (!SERVABLE.test(path) || !type) return c.notFound();
    try {
      const file = await readFile(join(rootDir, path));
      return c.body(file, 200, { "Content-Type": type, "Cache-Control": "no-cache" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return c.notFound();
      throw error;
    }
  };
}
