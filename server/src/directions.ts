// Walking directions from HeiGIT's OpenRouteService (foot-walking), following PottySpotty's lib/route.ts.
// The API key stays on the server: browsers call GET /api/directions, which checks limits and forwards.

export type RouteStep = { instruction: string; distance: number };

export type WalkingRoute = {
  /** [lng, lat] points along the path. */
  coordinates: [number, number][];
  /** Meters. */
  distance: number;
  /** Seconds. */
  duration: number;
  /** Turn by turn, e.g. "Turn left onto Huntington Avenue". */
  steps: RouteStep[];
};

// api.openrouteservice.org shut down in November 2026; HeiGIT APIs now live under api.heigit.org/<service>/<version>.
const ORS_URL = "https://api.heigit.org/openrouteservice/v2/directions/foot-walking/geojson";

/** Directions only start in or near Boston: the city's box plus about 3 km around it. */
const AREA = { south: 42.2 - 0.03, west: -71.2 - 0.03, north: 42.41 + 0.03, east: -70.95 + 0.03 };
export function isNearBoston(lat: number, lng: number) {
  return lat >= AREA.south && lat <= AREA.north && lng >= AREA.west && lng <= AREA.east;
}

type OrsStep = { instruction?: unknown; distance?: unknown };
type OrsFeature = {
  geometry?: { type?: string; coordinates?: unknown };
  properties?: { summary?: { distance?: unknown; duration?: unknown }; segments?: { steps?: OrsStep[] }[] };
};

/** Reads OpenRouteService's GeoJSON answer. Returns null when it has no usable route. */
export function parseOrsRoute(json: unknown): WalkingRoute | null {
  const feature = (json as { features?: OrsFeature[] } | null)?.features?.[0];
  const coords = feature?.geometry?.type === "LineString" ? feature.geometry.coordinates : null;
  if (!Array.isArray(coords)) return null;
  const coordinates = coords
    .filter((c): c is [number, number] => Array.isArray(c) && typeof c[0] === "number" && typeof c[1] === "number")
    .map(([lng, lat]) => [Math.round(lng * 1e6) / 1e6, Math.round(lat * 1e6) / 1e6] as [number, number]);
  if (coordinates.length < 2) return null;
  const steps = (feature?.properties?.segments ?? [])
    .flatMap((segment) => segment.steps ?? [])
    .filter((step) => typeof step.instruction === "string" && step.instruction)
    .map((step) => ({ instruction: step.instruction as string, distance: Number(step.distance) || 0 }));
  const { distance = 0, duration = 0 } = feature?.properties?.summary ?? {};
  return { coordinates, distance: Number(distance) || 0, duration: Number(duration) || 0, steps };
}

/** OpenRouteService error codes worth explaining (the rest are "try again"). */
function orsErrorMessage(json: unknown): string | null {
  const code = (json as { error?: { code?: number } } | null)?.error?.code;
  if (code === 2010) return "Couldn't find a walking path there from where you are.";
  if (code === 2004) return "That's too far to walk.";
  return null;
}

export async function fetchWalkingRoute(
  apiKey: string,
  from: { lat: number; lng: number },
  to: { lat: number; lng: number },
  fetchImpl: typeof fetch = fetch,
): Promise<{ route: WalkingRoute } | { error: string; status: 502 | 503 }> {
  const response = await fetchImpl(ORS_URL, {
    method: "POST",
    headers: { Authorization: apiKey, "Content-Type": "application/json", Accept: "application/geo+json" },
    body: JSON.stringify({ coordinates: [[from.lng, from.lat], [to.lng, to.lat]], instructions: true, units: "m" }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!response) return { error: "Couldn't reach the directions service. Try again in a moment.", status: 502 };
  const json: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 429) return { error: "Directions are busy right now. Try again in a minute.", status: 503 };
    return { error: orsErrorMessage(json) ?? "Couldn't get directions. Try again in a moment.", status: 502 };
  }
  const route = parseOrsRoute(json);
  return route ? { route } : { error: "Couldn't find a walking path there.", status: 502 };
}
