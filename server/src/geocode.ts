// Addresses for the search bar from HeiGIT's geocoder (Pelias, on OpenStreetMap and open address
// data), with the same key as walking directions. Only the server sees the key.
import { isNearBoston } from "./directions.ts";

/** HeiGIT moved its API; the old api.openrouteservice.org/geocode answers 410. */
export const GEOCODE_URL = "https://api.heigit.org/pelias/v1/search";
/** Boston and a little around it, the same area directions accept. */
const AREA = { south: 42.17, west: -71.23, north: 42.44, east: -70.92 };

export type AddressHit = {
  /** "360 Huntington Avenue" */
  name: string;
  /** Where it is, to tell same-named streets apart: "Fenway, Boston". */
  area: string | null;
  lat: number;
  lng: number;
};

type PeliasFeature = {
  geometry?: { coordinates?: unknown };
  properties?: { name?: unknown; label?: unknown; neighbourhood?: unknown; borough?: unknown; locality?: unknown; postalcode?: unknown };
};

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

/** The geocoder's features as hits inside the area, without repeats of the same name in the same spot. */
export function parseAddresses(body: unknown): AddressHit[] {
  const features = (body as { features?: PeliasFeature[] })?.features;
  if (!Array.isArray(features)) return [];
  const hits: AddressHit[] = [];
  for (const { geometry, properties = {} } of features) {
    const [lng, lat] = Array.isArray(geometry?.coordinates) ? (geometry.coordinates as unknown[]) : [];
    const name = text(properties.name) ?? text(properties.label);
    if (typeof lat !== "number" || typeof lng !== "number" || !name || !isNearBoston(lat, lng)) continue;
    const place = [text(properties.neighbourhood), text(properties.locality) ?? text(properties.borough)].filter(Boolean);
    const area = [...new Set(place)].join(", ") || text(properties.postalcode);
    const repeat = hits.some((hit) => hit.name === name && Math.abs(hit.lat - lat) < 0.0005 && Math.abs(hit.lng - lng) < 0.0005);
    if (!repeat) hits.push({ name, area, lat, lng });
  }
  return hits;
}

/** Up to five addresses for `query`, nearest to `near` first among equally good matches. */
export async function searchAddresses(
  apiKey: string,
  query: string,
  near: { lat: number; lng: number },
  fetchImpl: typeof fetch = fetch,
): Promise<{ hits: AddressHit[] } | { error: string; status: 502 | 503 }> {
  const params = new URLSearchParams({
    text: query,
    size: "6",
    layers: "address,street,venue,neighbourhood",
    "boundary.rect.min_lat": String(AREA.south),
    "boundary.rect.min_lon": String(AREA.west),
    "boundary.rect.max_lat": String(AREA.north),
    "boundary.rect.max_lon": String(AREA.east),
    "focus.point.lat": near.lat.toFixed(4),
    "focus.point.lon": near.lng.toFixed(4),
  });
  try {
    const response = await fetchImpl(`${GEOCODE_URL}?${params}`, {
      headers: { Authorization: apiKey, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 429) return { error: "Address search is busy. Try again in a minute.", status: 503 };
    if (!response.ok) return { error: "Address search isn't working right now.", status: 502 };
    return { hits: parseAddresses(await response.json()).slice(0, 5) };
  } catch {
    return { error: "Address search isn't working right now.", status: 502 };
  }
}
