// Boston's neighborhoods (outlines and 2020 population) for the team's neighborhood table, and which
// neighborhood each location is in.
import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";

/** Columns the importer reads and writes. The tables come from the team's DDL. */
export const NEIGHBORHOOD_COLUMNS: Record<string, string[]> = {
  neighborhood: ["neighborhood_id", "name", "boundary", "population", "population_year"],
  location: ["location_id", "coords", "neighborhood_id"],
};

export type MultiPolygon = { type: "MultiPolygon"; coordinates: number[][][][] };

export type Neighborhood = {
  name: string;
  /** Null for the three small neighborhoods the City's population figures fold into their neighbors. */
  population: number | null;
  populationYear: number | null;
  /** GeoJSON, longitude first. */
  boundary: MultiPolygon;
};

/** One feature of Analyze Boston's "Boston Neighborhood Boundaries" GeoJSON. */
type BoundaryFeature = {
  properties: { name: string };
  geometry: { type: "Polygon"; coordinates: number[][][] } | MultiPolygon;
};

/** One neighborhood in the Planning Department's nbhd2020.json (only the fields used here). */
type PopulationEntry = { Info: { dataYear: number }; Population: { Sex: { Sex_total_pop: number } } };

// 6 decimal places is about 10 cm, and halves the size of the City's file.
const round = (ring: number[][]) => ring.map(([lng, lat]) => [Number(lng.toFixed(6)), Number(lat.toFixed(6))]);

/** Combines the City's outlines with its population figures, matched by neighborhood name. */
export function parseNeighborhoods(
  boundaries: { features: BoundaryFeature[] },
  populations: Record<string, PopulationEntry>,
): Neighborhood[] {
  return boundaries.features
    .map(({ properties, geometry }) => {
      const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
      const counted = populations[properties.name];
      return {
        name: properties.name,
        // The City's figures are estimates with decimals.
        population: counted ? Math.round(counted.Population.Sex.Sex_total_pop) : null,
        populationYear: counted ? counted.Info.dataYear : null,
        boundary: { type: "MultiPolygon" as const, coordinates: polygons.map((polygon) => polygon.map(round)) },
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export type NeighborhoodResult = { added: number; changed: number; unchanged: number };

/**
 * Adds neighborhoods and updates ones already there (matched by name), keeping their ids so locations
 * stay linked. Neighborhoods missing from the data are left alone. All or nothing.
 */
export async function importNeighborhoods(db: Connection, neighborhoods: Neighborhood[]): Promise<NeighborhoodResult> {
  const result: NeighborhoodResult = { added: 0, changed: 0, unchanged: 0 };
  await db.beginTransaction();
  try {
    const [rows] = await db.query<RowDataPacket[]>("SELECT name FROM neighborhood");
    const existing = new Set(rows.map((row) => row.name as string));
    for (const { name, population, populationYear, boundary } of neighborhoods) {
      const shape = JSON.stringify(boundary);
      if (!existing.has(name)) {
        await db.execute(
          "INSERT INTO neighborhood (name, boundary, population, population_year) VALUES (?, ST_GeomFromGeoJSON(?), ?, ?)",
          [name, shape, population, populationYear],
        );
        result.added++;
        continue;
      }
      // Only rows that differ are written, so the team's UPDATE triggers only fire then.
      const [update] = await db.execute<ResultSetHeader>(
        `UPDATE neighborhood SET boundary = ST_GeomFromGeoJSON(?), population = ?, population_year = ?
          WHERE name = ?
            AND NOT (ST_AsBinary(boundary) = ST_AsBinary(ST_GeomFromGeoJSON(?))
                     AND population <=> ? AND population_year <=> ?)`,
        [shape, population, populationYear, name, shape, population, populationYear],
      );
      if (update.affectedRows) result.changed++;
      else result.unchanged++;
    }
    await db.commit();
    return result;
  } catch (error) {
    await db.rollback();
    throw error;
  }
}

export type AssignResult = { inNeighborhood: number; outside: number; changed: number };

/** Sets location.neighborhood_id to the neighborhood each location's point is in (null if none). */
export async function assignNeighborhoods(db: Connection): Promise<AssignResult> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT l.location_id, l.neighborhood_id AS current,
            (SELECT MIN(n.neighborhood_id) FROM neighborhood n WHERE ST_Contains(n.boundary, l.coords)) AS found
       FROM location l`,
  );
  const result: AssignResult = { inNeighborhood: 0, outside: 0, changed: 0 };
  await db.beginTransaction();
  try {
    for (const { location_id, current, found } of rows) {
      if (found === null) result.outside++;
      else result.inNeighborhood++;
      if (current === found) continue;
      await db.execute("UPDATE location SET neighborhood_id = ? WHERE location_id = ?", [found, location_id]);
      result.changed++;
    }
    await db.commit();
    return result;
  } catch (error) {
    await db.rollback();
    throw error;
  }
}
