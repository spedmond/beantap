// Reads Boston's public water stations from OpenStreetMap through the Overpass API.
// OpenStreetMap data is © OpenStreetMap contributors under the ODbL: both apps must credit it.

export const OVERPASS_URL = "https://overpass-api.de/api/interpreter";
const USER_AGENT = "water-station-importer/0.1";

/**
 * The Checkpoint 2 plan: everything tagged amenity=drinking_water or drinking_water:refill=yes inside
 * the City of Boston (Wikidata Q100). Almost no fountain in OSM has a name, so for each station it
 * also returns the named areas around it (parks, buildings, terminals, with their bounding boxes)
 * and the named streets within 60 m, which stationName() uses to describe where it is.
 */
export const STATIONS_QUERY = `[out:json][timeout:240];
area["boundary"="administrative"]["admin_level"="8"]["wikidata"="Q100"]->.boston;
(
  nw["amenity"="drinking_water"](area.boston);
  nw["drinking_water:refill"="yes"](area.boston);
)->.stations;
foreach.stations->.s(
  .s out tags center;
  .s is_in->.a;
  area.a["name"]->.named;
  (way(pivot.named); rel(pivot.named););
  out tags bb;
  way(around.s:60)["highway"]["name"];
  out tags geom;
);`;

type Tags = Record<string, string>;
type LatLon = { lat: number; lon: number };
type Bounds = { minlat: number; minlon: number; maxlat: number; maxlon: number };

export type OverpassElement = {
  type: "node" | "way" | "relation";
  id: number;
  tags?: Tags;
  lat?: number;
  lon?: number;
  center?: LatLon;
  bounds?: Bounds;
  geometry?: (LatLon | null)[];
};

export type OverpassResponse = {
  elements: OverpassElement[];
  remark?: string;
  osm3s?: { timestamp_osm_base?: string };
};

/** One row for LOCATION plus its WATER_STATION details. */
export type Station = {
  osmType: "node" | "way";
  osmId: number;
  name: string;
  lat: number;
  lng: number;
  address: string | null;
  /** Its own opening_hours, else those of the smallest named place around it (a park, a library). */
  openingHours: string | null;
  bottleFiller: boolean;
  fountain: boolean;
  seasonal: boolean;
};

export type FetchOptions = {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Wait before each retry. The public server is often full and asks clients to back off. */
  backoffMs?: number[];
  log?: (message: string) => void;
};

class OverpassError extends Error {}

const BUSY = new Set([429, 502, 503, 504]);

export async function fetchOverpass(query: string, options: FetchOptions = {}): Promise<OverpassResponse> {
  const {
    fetch: fetchImpl = fetch,
    sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
    backoffMs = [5_000, 15_000, 30_000, 60_000],
    log = () => {},
  } = options;

  for (let attempt = 0; ; attempt++) {
    let reason: string;
    try {
      const response = await fetchImpl(OVERPASS_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": USER_AGENT },
        body: new URLSearchParams({ data: query }),
        signal: AbortSignal.timeout(300_000),
      });
      if (response.ok) {
        const body = (await response.json()) as OverpassResponse;
        // A query that runs out of time or memory still answers 200, with partial data and a remark.
        if (body.remark) throw new OverpassError(`Overpass stopped before finishing: ${body.remark.trim()}`);
        if (!Array.isArray(body.elements)) throw new OverpassError("Overpass sent a response without elements.");
        return body;
      }
      if (!BUSY.has(response.status)) {
        throw new OverpassError(`Overpass answered HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
      }
      reason = `busy (HTTP ${response.status})`;
    } catch (error) {
      if (error instanceof OverpassError) throw error;
      reason = `unreachable (${(error as Error).message})`;
    }
    if (attempt >= backoffMs.length) {
      throw new Error(`Overpass is still ${reason} after ${attempt + 1} tries. Try again in a few minutes.`);
    }
    log(`Overpass is ${reason}; trying again in ${backoffMs[attempt] / 1000} s…`);
    await sleep(backoffMs[attempt]);
  }
}

/** Turns the STATIONS_QUERY response into stations, sorted by OSM id. */
export function parseStations(response: OverpassResponse): Station[] {
  // The response is in order: a station, the areas around it (bounds only), the streets near it
  // (with geometry), then the next station.
  type Group = { element: OverpassElement; point: LatLon; areas: OverpassElement[]; streets: OverpassElement[] };
  const groups: Group[] = [];
  for (const element of response.elements) {
    if (element.geometry) groups.at(-1)?.streets.push(element);
    else if (element.bounds) groups.at(-1)?.areas.push(element);
    else if (element.type !== "relation") {
      const point = element.lat !== undefined && element.lon !== undefined
        ? { lat: element.lat, lon: element.lon }
        : element.center;
      if (point) groups.push({ element, point, areas: [], streets: [] });
    }
  }

  const stations = new Map<string, Station>();
  for (const { element, point, areas, streets } of groups) {
    const tags = element.tags ?? {};
    const bottleFiller = tags.bottle === "yes" || tags.fountain === "bottle_refill" || tags["drinking_water:refill"] === "yes";
    const street = [tags["addr:housenumber"], tags["addr:street"]].filter(Boolean).join(" ");
    stations.set(`${element.type}/${element.id}`, {
      osmType: element.type as Station["osmType"],
      osmId: element.id,
      name: tags.name?.trim() || stationName(bottleFiller ? "Bottle filler" : "Drinking fountain", point, areas, streets),
      lat: point.lat,
      lng: point.lon,
      address: street || null,
      openingHours: tags.opening_hours?.trim() || placeHours(areas),
      bottleFiller,
      fountain: tags.amenity === "drinking_water" && tags.fountain !== "bottle_refill",
      seasonal: tags.seasonal !== undefined && tags.seasonal !== "no",
    });
  }
  return [...stations.values()].sort((a, b) => a.osmId - b.osmId);
}

// Keys that make a named area a recognizable place (a park, a library, an airport terminal).
const PLACE_KEYS = [
  "leisure", "amenity", "building", "landuse", "tourism", "aeroway", "historic",
  "public_transport", "railway", "natural", "shop", "man_made", "office",
];

/** Skips cities, neighborhoods, time zones and indoor levels ("Departures Level"). */
function isPlace(tags: Tags = {}): boolean {
  if (!tags.name || tags.indoor || tags.place || tags.admin_level) return false;
  return PLACE_KEYS.some((key) => key in tags) || tags.boundary === "protected_area" || tags.boundary === "national_park";
}

/** "Bottle filler at Jamaica Pond": the smallest named place around it, else the nearest street. */
function stationName(kind: string, point: LatLon, areas: OverpassElement[], streets: OverpassElement[]): string {
  let place: { name: string; size: number } | undefined;
  for (const area of areas) {
    if (!area.bounds || !isPlace(area.tags)) continue;
    const size = boxSize(area.bounds);
    if (!place || size < place.size) place = { name: area.tags!.name, size };
  }
  if (place) return `${kind} at ${place.name}`;

  let nearest: { name: string; distance: number } | undefined;
  for (const street of streets) {
    const distance = distanceToLine(point, (street.geometry ?? []).filter((p) => p !== null));
    if (!nearest || distance < nearest.distance) nearest = { name: street.tags!.name, distance };
  }
  return nearest ? `${kind} near ${nearest.name}` : kind;
}

/** A fountain inside a park or library can only be used while that place is open. */
function placeHours(areas: OverpassElement[]): string | null {
  let place: { hours: string; size: number } | undefined;
  for (const area of areas) {
    const hours = area.tags?.opening_hours?.trim();
    if (!area.bounds || !hours || !isPlace(area.tags)) continue;
    const size = boxSize(area.bounds);
    if (!place || size < place.size) place = { hours, size };
  }
  return place?.hours ?? null;
}

/** Bounding-box area in squared degrees of latitude: only used to compare places. */
function boxSize(b: Bounds): number {
  const widthScale = Math.cos((((b.minlat + b.maxlat) / 2) * Math.PI) / 180);
  return (b.maxlat - b.minlat) * (b.maxlon - b.minlon) * widthScale;
}

/** Distance from a point to a polyline in degrees of latitude (flat-earth; fine within 60 m). */
function distanceToLine(point: LatLon, line: LatLon[]): number {
  const scale = Math.cos((point.lat * Math.PI) / 180);
  const xy = (p: LatLon) => [p.lon * scale, p.lat];
  const [px, py] = xy(point);
  let best = Infinity;
  for (let i = 0; i + 1 < line.length; i++) {
    const [ax, ay] = xy(line[i]);
    const [bx, by] = xy(line[i + 1]);
    const dx = bx - ax;
    const dy = by - ay;
    const t = dx === 0 && dy === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
    best = Math.min(best, Math.hypot(px - (ax + t * dx), py - (ay + t * dy)));
  }
  return best;
}

/**
 * Every named place in Boston that could have a refill station: businesses, libraries, schools,
 * gyms, parks. They show on the map as gray dots that signed-in users can suggest as stations.
 */
export const PLACES_QUERY = `[out:json][timeout:300];
area["boundary"="administrative"]["admin_level"="8"]["wikidata"="Q100"]->.boston;
(
  nwr["amenity"]["name"](area.boston);
  nwr["shop"]["name"](area.boston);
  nwr["tourism"]["name"](area.boston);
  nwr["leisure"]["name"](area.boston);
  nwr["healthcare"]["name"](area.boston);
  nwr["office"]["name"](area.boston);
  nwr["craft"]["name"](area.boston);
);
out tags center;`;

/** One row for LOCATION without WATER_STATION details. */
export type Place = {
  osmType: "node" | "way" | "relation";
  osmId: number;
  name: string;
  lat: number;
  lng: number;
  address: string | null;
};

// The first of these a place has decides what kind of place it is (PottySpotty's import-places.ts).
const KIND_KEYS = ["amenity", "shop", "tourism", "healthcare", "leisure", "craft", "office"] as const;

// Named features that aren't somewhere a refill station would be (benches, parking, playgrounds).
const NOT_PLACES: Partial<Record<(typeof KIND_KEYS)[number], Set<string>>> = {
  amenity: new Set([
    "atm", "bench", "bicycle_parking", "bicycle_rental", "bicycle_repair_station", "car_sharing",
    "charging_station", "clock", "drinking_water", "fountain", "grave_yard", "loading_dock",
    "motorcycle_parking", "parcel_locker", "parking", "parking_entrance", "parking_space",
    "post_box", "recycling", "shelter", "taxi", "telephone", "vending_machine", "waste_basket",
    "waste_disposal",
  ]),
  leisure: new Set([
    "bandstand", "bleachers", "common", "dog_park", "firepit", "fitness_station", "garden",
    "nature_reserve", "outdoor_seating", "picnic_table", "pitch", "playground", "schoolyard",
    "slipway", "swimming_pool", "track",
  ]),
  tourism: new Set(["artwork", "information", "viewpoint"]),
};

/** Turns the PLACES_QUERY response into places, sorted by OSM type and id. */
export function parsePlaces(response: OverpassResponse): Place[] {
  const places = new Map<string, Place>();
  for (const element of response.elements) {
    const tags = element.tags ?? {};
    const name = tags.name?.trim();
    const kind = KIND_KEYS.find((key) => key in tags);
    const point = element.lat !== undefined && element.lon !== undefined ? { lat: element.lat, lon: element.lon } : element.center;
    if (!name || !kind || !point || NOT_PLACES[kind]?.has(tags[kind])) continue;
    const street = [tags["addr:housenumber"], tags["addr:street"]].filter(Boolean).join(" ");
    places.set(`${element.type}/${element.id}`, {
      osmType: element.type,
      osmId: element.id,
      name,
      lat: point.lat,
      lng: point.lon,
      address: street || null,
    });
  }
  const order = { node: 0, way: 1, relation: 2 };
  return [...places.values()].sort((a, b) => order[a.osmType] - order[b.osmType] || a.osmId - b.osmId);
}
