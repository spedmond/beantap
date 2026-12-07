import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/** The server/ folder. Relative paths in .env are resolved from here. */
export const serverDir = fileURLToPath(new URL("../", import.meta.url));

/** Loads server/.env into process.env. Variables already set in the shell win. */
export function loadEnvFile() {
  const file = resolve(serverDir, ".env");
  if (existsSync(file)) process.loadEnvFile(file);
}

export type Config = {
  databaseUrl: string;
  /** Certificate bundle for TLS to the database (Amazon's RDS bundle in production). */
  databaseCaFile?: string;
  port: number;
  /** The site's public URL. Requests that change data must come from this origin. */
  publicOrigin: string;
  /** Read the client IP from X-Forwarded-For (only behind a proxy that sets it). */
  trustProxy: boolean;
  /** HeiGIT OpenRouteService key for walking directions. Without it, the site links to Google Maps. */
  orsApiKey?: string;
};

const blankToUndefined = (value: unknown) => (value === "" ? undefined : value);

const Env = z.object({
  DATABASE_URL: z.preprocess(
    blankToUndefined,
    z.string({ error: "DATABASE_URL is not set. Copy .env.example to .env and fill it in." }),
  ),
  DATABASE_CA_FILE: z.preprocess(blankToUndefined, z.string().optional()),
  PORT: z.preprocess(blankToUndefined, z.coerce.number().int().min(1).max(65535).default(3000)),
  PUBLIC_ORIGIN: z.preprocess(blankToUndefined, z.string().optional()),
  TRUST_PROXY: z.preprocess(blankToUndefined, z.enum(["0", "1"]).default("0")),
  ORS_API_KEY: z.preprocess(blankToUndefined, z.string().optional()),
});

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    throw new Error(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("\n"));
  }
  const { DATABASE_URL, DATABASE_CA_FILE, PORT, PUBLIC_ORIGIN, TRUST_PROXY, ORS_API_KEY } = parsed.data;

  const publicOrigin = PUBLIC_ORIGIN ?? `http://localhost:${PORT}`;
  if (new URL(publicOrigin).origin !== publicOrigin) {
    throw new Error(`PUBLIC_ORIGIN must look like https://example.com (no path or trailing slash), got ${publicOrigin}`);
  }

  return {
    databaseUrl: DATABASE_URL,
    databaseCaFile: DATABASE_CA_FILE ? resolve(serverDir, DATABASE_CA_FILE) : undefined,
    port: PORT,
    publicOrigin,
    trustProxy: TRUST_PROXY === "1",
    orsApiKey: ORS_API_KEY,
  };
}
