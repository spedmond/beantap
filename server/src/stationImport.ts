// Writes OpenStreetMap stations into the team's location and water_station tables.
import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import type { Station } from "./osm.ts";
import type { Column } from "./schema.ts";

/** Columns the importer reads and writes. The tables come from the team's DDL. */
export const STATION_COLUMNS: Record<string, string[]> = {
  location: ["location_id", "osm_type", "osm_id", "name", "coords", "address", "opening_hours_raw", "source", "is_active", "created_at"],
  water_station: ["location_id", "bottle_filler", "fountain", "seasonal"],
  // Stations a moderator approved from a suggestion aren't in OSM's drinking-water list, so they stay.
  submission: ["location_id", "status"],
};

/** VARCHAR sizes from the team's DDL, so longer values are cut to fit instead of failing. */
export type TextLimits = Partial<Record<"osm_type" | "name" | "address" | "opening_hours_raw", number>>;

export function textLimits(columns: Column[]): TextLimits {
  const limits: TextLimits = {};
  for (const name of ["osm_type", "name", "address", "opening_hours_raw"] as const) {
    const length = columns.find((c) => c.table === "location" && c.column.toLowerCase() === name)?.maxLength;
    if (length) limits[name] = length;
  }
  return limits;
}

export type ImportResult = { added: number; changed: number; unchanged: number; deactivated: number };

/**
 * Adds new stations, updates ones already imported (matched by osm_type and osm_id), and marks OSM
 * stations that are no longer in OpenStreetMap as inactive, so their reviews and favorites survive.
 * Places without a station (import:places) and stations approved from suggestions are left alone.
 * It never reactivates a location: one turned off by "missing" reports stays off. All or nothing.
 */
export async function importStations(
  db: Connection,
  stations: Station[],
  options: { now?: Date; limits?: TextLimits } = {},
): Promise<ImportResult> {
  const now = options.now ?? new Date();
  const createdAt = new Date(Math.floor(now.getTime() / 1000) * 1000); // DATETIME keeps whole seconds
  const fit = (value: string | null, column: keyof TextLimits) => {
    const max = options.limits?.[column];
    return value !== null && max ? value.slice(0, max) : value;
  };

  await db.beginTransaction();
  try {
    // Current values, so only rows that differ get written (and the team's UPDATE triggers only fire then).
    const [rows] = await db.query<RowDataPacket[]>(
      `SELECT l.location_id, l.osm_type, l.osm_id, l.is_active, l.name, l.address, l.opening_hours_raw,
              ST_Latitude(l.coords) AS lat, ST_Longitude(l.coords) AS lng,
              w.location_id AS station_id, w.bottle_filler, w.fountain, w.seasonal,
              EXISTS (SELECT 1 FROM submission s WHERE s.location_id = l.location_id AND s.status = 'approved') AS approved
         FROM location l LEFT JOIN water_station w ON w.location_id = l.location_id
        WHERE l.source = 'osm'`,
    );
    // Every OSM location, so a place (gray dot) that OSM now tags as a station gains its water_station row.
    const existing = new Map(rows.map((row) => [`${row.osm_type}/${row.osm_id}`, row]));
    // Only stations OSM gave us can leave with OSM; places belong to import:places.
    const active = rows.filter((row) => Number(row.is_active) === 1 && row.station_id !== null && Number(row.approved) === 0);
    // A cut-off download would otherwise mark most of Boston inactive.
    if (stations.length === 0 || stations.length < active.length * 0.8) {
      throw new Error(
        `Only ${stations.length} stations came in, but ${active.length} are active in the database. ` +
          "That looks like an incomplete download, so nothing was changed.",
      );
    }

    const result: ImportResult = { added: 0, changed: 0, unchanged: 0, deactivated: 0 };
    const imported = new Set<string>();
    for (const station of stations) {
      const key = `${fit(station.osmType, "osm_type")}/${station.osmId}`;
      imported.add(key);
      const name = fit(station.name, "name");
      const address = fit(station.address, "address");
      const hours = fit(station.openingHours, "opening_hours_raw");
      const point = JSON.stringify({ type: "Point", coordinates: [station.lng, station.lat] }); // GeoJSON is lng, lat
      const flags = [station.bottleFiller, station.fountain, station.seasonal].map(Number);

      const row = existing.get(key);
      if (!row) {
        const [insert] = await db.execute<ResultSetHeader>(
          `INSERT INTO location (osm_type, osm_id, name, coords, address, opening_hours_raw, source, is_active, created_at)
           VALUES (?, ?, ?, ST_GeomFromGeoJSON(?), ?, ?, 'osm', TRUE, ?)`,
          [fit(station.osmType, "osm_type"), station.osmId, name, point, address, hours, createdAt],
        );
        await db.execute(
          "INSERT INTO water_station (location_id, bottle_filler, fountain, seasonal) VALUES (?, ?, ?, ?)",
          [insert.insertId, ...flags],
        );
        result.added++;
        continue;
      }

      const moved = Math.abs(row.lat - station.lat) > 1e-9 || Math.abs(row.lng - station.lng) > 1e-9;
      const locationChanged = moved || row.name !== name || row.address !== address || row.opening_hours_raw !== hours;
      if (locationChanged) {
        await db.execute(
          "UPDATE location SET name = ?, coords = ST_GeomFromGeoJSON(?), address = ?, opening_hours_raw = ? WHERE location_id = ?",
          [name, point, address, hours, row.location_id],
        );
      }
      const stationChanged = row.station_id === null
        || flags.some((flag, i) => flag !== Number([row.bottle_filler, row.fountain, row.seasonal][i]));
      if (stationChanged) {
        await db.execute(
          `INSERT INTO water_station (location_id, bottle_filler, fountain, seasonal) VALUES (?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE bottle_filler = ?, fountain = ?, seasonal = ?`,
          [row.location_id, ...flags, ...flags],
        );
      }
      if (locationChanged || stationChanged) result.changed++;
      else result.unchanged++;
    }

    const gone = active.filter((row) => !imported.has(`${row.osm_type}/${row.osm_id}`)).map((row) => row.location_id);
    if (gone.length) {
      await db.query("UPDATE location SET is_active = FALSE WHERE location_id IN (?)", [gone]);
      result.deactivated = gone.length;
    }

    await db.commit();
    return result;
  } catch (error) {
    await db.rollback();
    throw error;
  }
}
