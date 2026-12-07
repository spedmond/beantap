// Writes OpenStreetMap places into the team's location table without a water_station row: the map's
// gray dots, which signed-in users can suggest as refill stations.
import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import type { Place } from "./osm.ts";
import type { TextLimits } from "./stationImport.ts";

/** Columns the importer reads and writes. The tables come from the team's DDL. */
export const PLACE_COLUMNS: Record<string, string[]> = {
  location: ["location_id", "osm_type", "osm_id", "name", "coords", "address", "source", "is_active", "created_at"],
  water_station: ["location_id"],
};

export type PlaceResult = {
  added: number;
  changed: number;
  unchanged: number;
  deactivated: number;
  /** Already refill stations: left to import:osm (or to the moderator who approved them). */
  stations: number;
};

const BATCH = 500; // rows per INSERT, so 10,000 places take 20 round trips to RDS, not 10,000

/**
 * Adds new places, updates ones already imported (matched by osm_type and osm_id), and marks places
 * that left OpenStreetMap inactive. Never touches a location that has a water_station row, and never
 * reactivates one. All or nothing.
 */
export async function importPlaces(
  db: Connection,
  places: Place[],
  options: { now?: Date; limits?: TextLimits } = {},
): Promise<PlaceResult> {
  const now = options.now ?? new Date();
  const createdAt = new Date(Math.floor(now.getTime() / 1000) * 1000); // DATETIME keeps whole seconds
  const fit = (value: string | null, column: keyof TextLimits) => {
    const max = options.limits?.[column];
    return value !== null && max ? value.slice(0, max) : value;
  };

  await db.beginTransaction();
  try {
    const [rows] = await db.query<RowDataPacket[]>(
      `SELECT l.location_id, l.osm_type, l.osm_id, l.is_active, l.name, l.address,
              ST_Latitude(l.coords) AS lat, ST_Longitude(l.coords) AS lng,
              w.location_id IS NOT NULL AS is_station
         FROM location l LEFT JOIN water_station w ON w.location_id = l.location_id
        WHERE l.source = 'osm'`,
    );
    const existing = new Map(rows.map((row) => [`${row.osm_type}/${row.osm_id}`, row]));
    const active = rows.filter((row) => Number(row.is_active) === 1 && Number(row.is_station) === 0);
    // A cut-off download would otherwise mark most of Boston inactive.
    if (places.length === 0 || places.length < active.length * 0.8) {
      throw new Error(
        `Only ${places.length} places came in, but ${active.length} are active in the database. ` +
          "That looks like an incomplete download, so nothing was changed.",
      );
    }

    const result: PlaceResult = { added: 0, changed: 0, unchanged: 0, deactivated: 0, stations: 0 };
    const imported = new Set<string>();
    const additions: unknown[][] = [];
    for (const place of places) {
      const osmType = fit(place.osmType, "osm_type")!;
      const key = `${osmType}/${place.osmId}`;
      imported.add(key);
      const name = fit(place.name, "name");
      const address = fit(place.address, "address");
      const point = JSON.stringify({ type: "Point", coordinates: [place.lng, place.lat] }); // GeoJSON is lng, lat

      const row = existing.get(key);
      if (!row) {
        additions.push([osmType, place.osmId, name, point, address, createdAt]);
      } else if (Number(row.is_station) === 1) {
        result.stations++;
      } else if (
        row.name !== name || row.address !== address ||
        Math.abs(row.lat - place.lat) > 1e-9 || Math.abs(row.lng - place.lng) > 1e-9
      ) {
        await db.execute(
          "UPDATE location SET name = ?, coords = ST_GeomFromGeoJSON(?), address = ? WHERE location_id = ?",
          [name, point, address, row.location_id],
        );
        result.changed++;
      } else {
        result.unchanged++;
      }
    }

    for (let i = 0; i < additions.length; i += BATCH) {
      const batch = additions.slice(i, i + BATCH);
      const [insert] = await db.query<ResultSetHeader>(
        `INSERT INTO location (osm_type, osm_id, name, coords, address, source, is_active, created_at)
         VALUES ${batch.map(() => "(?, ?, ?, ST_GeomFromGeoJSON(?), ?, 'osm', TRUE, ?)").join(", ")}`,
        batch.flat(),
      );
      result.added += insert.affectedRows;
    }

    const gone = active.filter((row) => !imported.has(`${row.osm_type}/${row.osm_id}`)).map((row) => row.location_id);
    for (let i = 0; i < gone.length; i += BATCH) {
      await db.query("UPDATE location SET is_active = FALSE WHERE location_id IN (?)", [gone.slice(i, i + BATCH)]);
    }
    result.deactivated = gone.length;

    await db.commit();
    return result;
  } catch (error) {
    await db.rollback();
    throw error;
  }
}
