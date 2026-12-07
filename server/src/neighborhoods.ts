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

type Shape = { id: number; polygons: number[][][][]; box: [number, number, number, number] };

/** Even-odd ray casting over a polygon's rings, so holes count as outside. Longitude is x. */
function inPolygon(lng: number, lat: number, rings: number[][][]): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

/** The lowest-numbered neighborhood whose outline holds the point, or null. */
export function findNeighborhood(shapes: Shape[], lat: number, lng: number): number | null {
  for (const { id, polygons, box: [west, south, east, north] } of shapes) {
    if (lng < west || lng > east || lat < south || lat > north) continue;
    if (polygons.some((rings) => inPolygon(lng, lat, rings))) return id;
  }
  return null;
}

/**
 * Sets location.neighborhood_id to the neighborhood each location's point is in (null if none),
 * writing only rows that change. The point-in-polygon test runs here: MySQL's ST_Contains takes about
 * 1 ms per test on curved-earth coordinates, minutes for Boston's 6,000 places on a small RDS server.
 * Treating longitude and latitude as flat is off by centimeters at most along the City's short edges.
 */
export async function assignNeighborhoods(db: Connection): Promise<AssignResult> {
  const [outlines] = await db.query<RowDataPacket[]>(
    "SELECT neighborhood_id, ST_AsGeoJSON(boundary) AS shape FROM neighborhood ORDER BY neighborhood_id",
  );
  const shapes: Shape[] = outlines.map((row) => {
    const shape = typeof row.shape === "string" ? JSON.parse(row.shape) : row.shape; // GeoJSON: longitude first
    const polygons: number[][][][] = shape.type === "Polygon" ? [shape.coordinates] : shape.coordinates;
    const points = polygons.flat(2);
    const lngs = points.map((p) => p[0]);
    const lats = points.map((p) => p[1]);
    return { id: row.neighborhood_id, polygons, box: [Math.min(...lngs), Math.min(...lats), Math.max(...lngs), Math.max(...lats)] };
  });

  const [locations] = await db.query<RowDataPacket[]>(
    "SELECT location_id, neighborhood_id, ST_Latitude(coords) AS lat, ST_Longitude(coords) AS lng FROM location",
  );
  const result: AssignResult = { inNeighborhood: 0, outside: 0, changed: 0 };
  const changes: [number, number | null][] = [];
  for (const { location_id, neighborhood_id, lat, lng } of locations) {
    const found = findNeighborhood(shapes, lat, lng);
    if (found === null) result.outside++;
    else result.inNeighborhood++;
    if (found !== neighborhood_id) changes.push([location_id, found]);
  }

  await db.beginTransaction();
  try {
    // 500 rows per UPDATE, so a first run over 6,000 places is a dozen round trips.
    for (let i = 0; i < changes.length; i += 500) {
      const batch = changes.slice(i, i + 500);
      await db.query(
        `UPDATE location SET neighborhood_id = CASE location_id ${batch.map(() => "WHEN ? THEN ?").join(" ")} END
          WHERE location_id IN (?)`,
        [...batch.flat(), batch.map(([id]) => id)],
      );
    }
    await db.commit();
  } catch (error) {
    await db.rollback();
    throw error;
  }
  result.changed = changes.length;
  return result;
}
