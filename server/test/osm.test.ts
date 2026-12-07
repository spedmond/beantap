// Reading OpenStreetMap data. No network: Overpass responses are written out by hand.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fetchOverpass, OVERPASS_URL, parsePlaces, parseStations, type OverpassElement, type Station } from "../src/osm.ts";

const box = (minlat: number, minlon: number, maxlat: number, maxlon: number) => ({ minlat, minlon, maxlat, maxlon });
const area = (id: number, tags: Record<string, string>, bounds: ReturnType<typeof box>): OverpassElement => ({
  type: "relation", id, tags, bounds,
});
const street = (id: number, name: string, points: [number, number][]): OverpassElement => ({
  type: "way",
  id,
  tags: { highway: "residential", name },
  bounds: box(0, 0, 1, 1), // Overpass sends bounds with geometry too
  geometry: points.map(([lat, lon]) => ({ lat, lon })),
});

// Same shape as the STATIONS_QUERY response: each station, then its areas, then its streets.
const elements: OverpassElement[] = [
  { type: "node", id: 101, lat: 42.3163, lon: -71.1213, tags: { amenity: "drinking_water", bottle: "yes", fountain: "bubbler", seasonal: "yes" } },
  area(1, { name: "America/New_York Timezone", boundary: "timezone" }, box(42.31, -71.13, 42.32, -71.11)),
  area(2, { name: "Boston", boundary: "administrative", admin_level: "8" }, box(42.31, -71.13, 42.32, -71.11)),
  area(3, { name: "Emerald Necklace", leisure: "park", opening_hours: "05:00-23:00" }, box(42.2, -71.2, 42.4, -71.0)),
  area(4, { name: "Jamaica Pond", leisure: "park", opening_hours: "06:00-23:30" }, box(42.30, -71.13, 42.33, -71.10)),
  street(5, "Jamaicaway", [[42.3160, -71.1220], [42.3170, -71.1200]]),

  { type: "node", id: 102, lat: 42.3700, lon: -71.0200, tags: { amenity: "drinking_water" } },
  area(6, { name: "Departures Level", indoor: "level", opening_hours: "04:00-23:00" }, box(42.369, -71.021, 42.371, -71.019)),
  area(7, { name: "Logan International Airport", aeroway: "aerodrome" }, box(42.35, -71.04, 42.39, -70.99)),
  area(8, { name: "Terminal E", aeroway: "terminal", building: "yes" }, box(42.368, -71.022, 42.372, -71.018)),

  { type: "node", id: 103, lat: 42.3550, lon: -71.0640, tags: { amenity: "drinking_water", fountain: "bottle_refill" } },
  street(9, "Boylston Street", [[42.3560, -71.0650], [42.3560, -71.0630]]),
  street(10, "Tremont Street", [[42.3549, -71.0650], [42.3551, -71.0630]]),

  { type: "node", id: 104, lat: 42.3170, lon: -71.1180, tags: { amenity: "drinking_water", name: " Perkins & Jamaicaway fountain ", seasonal: "no", opening_hours: "24/7" } },
  area(11, { name: "Jamaica Pond", leisure: "park", opening_hours: "06:00-23:30" }, box(42.30, -71.13, 42.33, -71.10)),

  { type: "way", id: 105, center: { lat: 42.3500, lon: -71.0700 }, tags: { amenity: "cafe", "drinking_water:refill": "yes", name: "Corner Cafe", "addr:housenumber": "12", "addr:street": "Main Street" } },

  { type: "node", id: 106, lat: 42.3000, lon: -71.0500, tags: { amenity: "drinking_water", bottle: "no" } },
];

describe("parseStations", () => {
  const stations = parseStations({ elements });
  const byId = new Map(stations.map((s) => [s.osmId, s]));

  it("returns one station per OSM feature, sorted by id", () => {
    assert.deepEqual(stations.map((s) => `${s.osmType}/${s.osmId}`), ["node/101", "node/102", "node/103", "node/104", "way/105", "node/106"]);
  });

  it("names a station after the smallest place around it, skipping time zones and city limits", () => {
    assert.equal(byId.get(101)!.name, "Bottle filler at Jamaica Pond");
  });

  it("skips indoor levels and picks the terminal over the whole airport", () => {
    assert.equal(byId.get(102)!.name, "Drinking fountain at Terminal E");
  });

  it("falls back to the nearest street, whatever order streets arrive in", () => {
    assert.equal(byId.get(103)!.name, "Bottle filler near Tremont Street");
  });

  it("keeps a station's own OSM name and hours", () => {
    assert.equal(byId.get(104)!.name, "Perkins & Jamaicaway fountain");
    assert.equal(byId.get(104)!.openingHours, "24/7");
  });

  it("takes the hours of the smallest place around it that has some, unless it has its own", () => {
    assert.equal(byId.get(101)!.openingHours, "06:00-23:30"); // Jamaica Pond, not the whole Emerald Necklace
    assert.equal(byId.get(104)!.openingHours, "24/7");
    assert.equal(byId.get(102)!.openingHours, null); // only the indoor level has hours
    assert.equal(byId.get(103)!.openingHours, null);
  });

  it("says just what it is when nothing named is nearby", () => {
    assert.equal(byId.get(106)!.name, "Drinking fountain");
  });

  it("maps OSM tags to the water_station flags", () => {
    const flags = (s: Station) => ({ bottleFiller: s.bottleFiller, fountain: s.fountain, seasonal: s.seasonal });
    assert.deepEqual(flags(byId.get(101)!), { bottleFiller: true, fountain: true, seasonal: true });
    assert.deepEqual(flags(byId.get(103)!), { bottleFiller: true, fountain: false, seasonal: false }); // fountain=bottle_refill
    assert.deepEqual(flags(byId.get(104)!), { bottleFiller: false, fountain: true, seasonal: false }); // seasonal=no
    assert.deepEqual(flags(byId.get(105)!), { bottleFiller: true, fountain: false, seasonal: false }); // refill cafe
    assert.deepEqual(flags(byId.get(106)!), { bottleFiller: false, fountain: true, seasonal: false });
  });

  it("uses a building's center and its address", () => {
    const cafe = byId.get(105)!;
    assert.deepEqual([cafe.lat, cafe.lng, cafe.address], [42.35, -71.07, "12 Main Street"]);
    assert.equal(byId.get(101)!.address, null);
  });
});

describe("parsePlaces", () => {
  const places = parsePlaces({
    elements: [
      { type: "way", id: 7, center: { lat: 42.35, lon: -71.06 }, tags: { amenity: "library", name: " Central Library ", "addr:housenumber": "700", "addr:street": "Boylston Street" } },
      { type: "node", id: 3, lat: 42.36, lon: -71.05, tags: { shop: "coffee", name: "Bean There" } },
      { type: "node", id: 4, lat: 42.36, lon: -71.05, tags: { amenity: "bench", name: "Memorial Bench" } }, // not a place
      { type: "node", id: 5, lat: 42.36, lon: -71.05, tags: { leisure: "playground", name: "Tot Lot" } }, // not a place
      { type: "node", id: 6, lat: 42.36, lon: -71.05, tags: { shop: "bakery" } }, // no name
      { type: "relation", id: 9, center: { lat: 42.31, lon: -71.12 }, tags: { leisure: "park", name: "Jamaica Pond" } },
    ],
  });

  it("keeps named places people go to, with their position and address", () => {
    assert.deepEqual(places, [
      { osmType: "node", osmId: 3, name: "Bean There", lat: 42.36, lng: -71.05, address: null },
      { osmType: "way", osmId: 7, name: "Central Library", lat: 42.35, lng: -71.06, address: "700 Boylston Street" },
      { osmType: "relation", osmId: 9, name: "Jamaica Pond", lat: 42.31, lng: -71.12, address: null },
    ]);
  });
});

describe("fetchOverpass", () => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  /** A fetch that plays back the given replies in order and records each request. */
  function fakeFetch(...replies: (Response | Error)[]) {
    const requests: { url: string; init: RequestInit }[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      const reply = replies.shift();
      if (!reply) throw new Error("no more replies");
      if (reply instanceof Error) throw reply;
      return reply;
    }) as unknown as typeof globalThis.fetch;
    return { fetch, requests };
  }
  const noWait = (waits: number[] = []) => ({ sleep: async (ms: number) => void waits.push(ms), backoffMs: [1, 2, 3] });

  it("posts the query and retries with growing waits while the server is busy", async () => {
    const fake = fakeFetch(new Response("busy", { status: 502 }), new TypeError("fetch failed"), json({ elements: [] }));
    const waits: number[] = [];
    const response = await fetchOverpass("[out:json];node(1);out;", { fetch: fake.fetch, ...noWait(waits) });
    assert.deepEqual(response, { elements: [] });
    assert.deepEqual(waits, [1, 2]);
    assert.equal(fake.requests.length, 3);
    const { url, init } = fake.requests[0];
    assert.equal(url, OVERPASS_URL);
    assert.equal(init.method, "POST");
    assert.equal((init.body as URLSearchParams).get("data"), "[out:json];node(1);out;");
    assert.match((init.headers as Record<string, string>)["user-agent"], /\S/);
  });

  it("rejects a result that Overpass cut off, without retrying", async () => {
    const fake = fakeFetch(json({ elements: [{ type: "node", id: 1 }], remark: "runtime error: Query timed out" }));
    await assert.rejects(fetchOverpass("q", { fetch: fake.fetch, ...noWait() }), /stopped before finishing: runtime error/);
    assert.equal(fake.requests.length, 1);
  });

  it("doesn't retry a query the server rejects", async () => {
    const fake = fakeFetch(new Response("syntax error", { status: 400 }));
    await assert.rejects(fetchOverpass("q", { fetch: fake.fetch, ...noWait() }), /HTTP 400: syntax error/);
    assert.equal(fake.requests.length, 1);
  });

  it("gives up after the last wait", async () => {
    const busy = () => new Response("busy", { status: 504 });
    const fake = fakeFetch(busy(), busy(), busy(), busy());
    await assert.rejects(fetchOverpass("q", { fetch: fake.fetch, ...noWait() }), /still busy \(HTTP 504\) after 4 tries/);
  });
});
