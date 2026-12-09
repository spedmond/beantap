import { readFileSync } from "node:fs";
import mysql, { type ConnectionOptions, type Pool, type PoolConnection } from "mysql2/promise";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Connection settings shared by the server, scripts and tests. Remote databases (RDS) must use
 * TLS with a certificate bundle, so a password never crosses the internet unencrypted.
 */
export function connectionOptions(databaseUrl: string, caFile?: string): ConnectionOptions {
  const url = new URL(databaseUrl);
  if (url.protocol !== "mysql:") throw new Error("DATABASE_URL must start with mysql://");
  const local = LOCAL_HOSTS.has(url.hostname);
  if (!local && !caFile) {
    throw new Error(
      `DATABASE_CA_FILE is not set. Connections to ${url.hostname} must use TLS: download Amazon's ` +
        "certificate bundle and point DATABASE_CA_FILE at it (see server/README.md).",
    );
  }

  return {
    uri: databaseUrl,
    // verifyIdentity also checks the certificate was issued to this hostname. mysql2 leaves it
    // off by default, which would accept any certificate Amazon's CA ever signed.
    ssl: caFile ? { ca: readFileSync(caFile), rejectUnauthorized: true, verifyIdentity: true } : undefined,
    // MySQL 8's default sign-in (caching_sha2_password) needs the server's public key when the
    // connection isn't TLS. Fetching it is only unsafe across a network, so allow it for this
    // computer's own MySQL. Remote databases always use TLS, which doesn't need it.
    allowPublicKeyRetrieval: local && !caFile,
    // DATETIME columns hold UTC. Without this, mysql2 converts using the laptop's time zone.
    timezone: "Z",
    // AVG(rating) and other DECIMAL results come back as numbers instead of strings.
    decimalNumbers: true,
    supportBigNumbers: true,
  };
}

/** One connection pool for the whole server. */
export function createDbPool(databaseUrl: string, caFile?: string): Pool {
  return mysql.createPool({ ...connectionOptions(databaseUrl, caFile), connectionLimit: 10 });
}

/** Runs `work` in a transaction on one connection: all of it is written, or none. */
export async function inTransaction<T>(db: Pool, work: (connection: PoolConnection) => Promise<T>): Promise<T> {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const result = await work(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}
