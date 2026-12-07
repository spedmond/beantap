// The real map: MapLibre GL with OpenFreeMap's free vector tiles (no API key needed).
// Map data © OpenStreetMap contributors; MapLibre shows the credit in the corner.
//
// render() in app.ts rebuilds the page's HTML on every change, which would throw away a map
// each time. So this module keeps one map in its own element and moves that element into the
// placeholder (.map-canvas) of whichever view is showing.
// @ts-ignore: served from server/node_modules by the API server (see server/src/static.ts)
import { AttributionControl, Map as MapLibreMap, Marker } from './vendor/maplibre-gl.mjs';

export interface Pin {
  id: number;
  lat: number;
  lng: number;
  label: string;
  /** CSS class for the pin's color: working, broken, dirty, closed or unreported. */
  tone: string;
  /** An SVG icon from icons.ts (our own markup), or '' for none. */
  icon: string;
}

/** Where the visitor is, from the browser. Accuracy is in meters. */
export interface UserPosition {
  lat: number;
  lng: number;
  accuracy: number;
}

/** What the map controls show: the compass turns with the bearing, zoom buttons stop at the limits. */
export interface Camera {
  bearing: number;
  atMinZoom: boolean;
  atMaxZoom: boolean;
}

/** A place that isn't a refill station: drawn as a gray dot that can be clicked. */
export interface PlaceDot {
  id: number;
  lat: number;
  lng: number;
}

/** What's on screen, for loading the places in view. */
export interface View {
  west: number;
  south: number;
  east: number;
  north: number;
  zoom: number;
}

/** Gray dots show from this zoom in (a few streets across), as in PottySpotty. */
export const PLACES_MIN_ZOOM = 15;

const STYLE = 'https://tiles.openfreemap.org/styles/positron';
const BOSTON_COMMON: [number, number] = [-71.0656, 42.355]; // lng, lat
const MIN_ZOOM = 10;
const MAX_ZOOM = 19;
/** Below this zoom, station pins shrink to dots so they don't pile up. */
const FAR_ZOOM = 13.5;
const ACCENT = '#086887';

const element = document.createElement('div');
element.className = 'map-canvas';
let map: any = null;
let markers: any[] = [];
let placeFeatures: object[] = [];
let selectedPlace = 0;
let onPlace: (id: number) => void = () => {};
let onView: (view: View) => void = () => {};
let onCamera: (camera: Camera) => void = () => {};
let userFeatures: object[] = [];
let userAccuracy = 0;
let userLat = 0;
let userHeading: number | null = null;
let routeLine: [number, number][] = [];
/** How much of the map's bottom edge the phone's bottom sheet covers (0 on wider screens). */
let bottomInset = 0;
const insets = () => ({ top: 0, right: 0, bottom: bottomInset, left: 0 });

const currentView = (): View => {
  const bounds = map.getBounds();
  return { west: bounds.getWest(), south: bounds.getSouth(), east: bounds.getEast(), north: bounds.getNorth(), zoom: map.getZoom() };
};
const isSelected = () => ['==', ['get', 'id'], selectedPlace];

/** The heading arrow: an upward navigation arrow in the app's blue with a white edge, drawn at the screen's density. */
function arrowImage() {
  const ratio = Math.min(Math.ceil(window.devicePixelRatio || 1), 3);
  const size = 40;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size * ratio;
  const context = canvas.getContext('2d')!;
  context.scale(ratio, ratio);
  context.beginPath();
  context.moveTo(20, 5); // tip
  context.lineTo(32, 35);
  context.lineTo(20, 26); // notch
  context.lineTo(8, 35);
  context.closePath();
  context.lineJoin = 'round';
  context.lineWidth = 3;
  context.strokeStyle = '#ffffff';
  context.shadowColor = 'rgba(16, 37, 48, 0.35)';
  context.shadowBlur = 4;
  context.shadowOffsetY = 1;
  context.stroke();
  context.shadowColor = 'transparent';
  context.fillStyle = ACCENT;
  context.fill();
  return { image: context.getImageData(0, 0, canvas.width, canvas.height), ratio };
}

/** A radius in meters as circle pixels at every zoom (Web Mercator: pixels double per zoom level). */
const metersToPixels = (meters: number, lat: number) => {
  const atZoom0 = meters / ((40_075_016.686 * Math.cos((lat * Math.PI) / 180)) / 512);
  return ['interpolate', ['exponential', 2], ['zoom'], 0, atZoom0, 22, atZoom0 * 2 ** 22];
};

export function camera(): Camera {
  const zoom = map?.getZoom() ?? 12.5;
  return { bearing: map?.getBearing() ?? 0, atMinZoom: zoom <= MIN_ZOOM + 0.01, atMaxZoom: zoom >= MAX_ZOOM - 0.01 };
}

/** Puts the map where render() left a .map-canvas placeholder. */
export function mountMap(slot: Element) {
  slot.replaceWith(element);
  if (map) {
    map.resize();
    return;
  }
  map = new MapLibreMap({
    container: element, style: STYLE, center: BOSTON_COMMON, zoom: 12.5,
    minZoom: MIN_ZOOM, maxZoom: MAX_ZOOM, attributionControl: false,
  });
  map.setPadding(insets());
  element.classList.add('far');
  map.addControl(new AttributionControl({ compact: true }), 'bottom-left');
  map.on('load', () => {
    // Positron is gray throughout; tint water and parks toward the app's blues and greens.
    if (map.getLayer('water')) map.setPaintProperty('water', 'fill-color', '#c9e2ec');
    if (map.getLayer('park')) map.setPaintProperty('park', 'fill-color', '#dcebd6');

    // Thousands of places would be too many HTML markers, so MapLibre draws them as a circle layer.
    map.addSource('places', { type: 'geojson', data: { type: 'FeatureCollection', features: placeFeatures } });
    map.addLayer({
      id: 'places', type: 'circle', source: 'places', minzoom: PLACES_MIN_ZOOM,
      filter: ['!', isSelected()],
      paint: { 'circle-color': '#8a8f98', 'circle-radius': 4.5, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1.5 },
    });

    // Walking directions: a teal line with a white edge, above the gray dots and under the blue one.
    map.addSource('route', { type: 'geojson', data: routeData() });
    map.addLayer({
      id: 'route-casing', type: 'line', source: 'route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#ffffff', 'line-width': 9 },
    });
    map.addLayer({
      id: 'route-line', type: 'line', source: 'route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': ACCENT, 'line-width': 5 },
    });
    // The selected place sits above the route, so a route to it ends in the dot instead of covering it.
    map.addLayer({
      id: 'place-selected', type: 'circle', source: 'places', minzoom: PLACES_MIN_ZOOM,
      filter: isSelected(),
      paint: { 'circle-color': ACCENT, 'circle-radius': 7, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2 },
    });

    // You are here: a blue dot inside a faint circle as wide as the location's accuracy.
    map.addSource('me', { type: 'geojson', data: { type: 'FeatureCollection', features: userFeatures } });
    map.addLayer({
      id: 'me-accuracy', type: 'circle', source: 'me',
      paint: {
        'circle-radius': metersToPixels(userAccuracy, userLat),
        'circle-color': ACCENT, 'circle-opacity': 0.12,
        'circle-stroke-color': ACCENT, 'circle-stroke-opacity': 0.3, 'circle-stroke-width': 1,
        'circle-pitch-alignment': 'map',
      },
    });
    map.addLayer({
      id: 'me-dot', type: 'circle', source: 'me',
      layout: { visibility: userHeading === null ? 'visible' : 'none' },
      paint: { 'circle-radius': 7, 'circle-color': ACCENT, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 3 },
    });
    // During directions the dot turns into an arrow. 'map' alignment keeps it pointing at the same
    // compass direction when the map itself is rotated.
    const arrow = arrowImage();
    map.addImage('me-arrow', arrow.image, { pixelRatio: arrow.ratio });
    map.addLayer({
      id: 'me-arrow', type: 'symbol', source: 'me',
      layout: {
        'icon-image': 'me-arrow', 'icon-rotate': userHeading ?? 0,
        'icon-rotation-alignment': 'map', 'icon-pitch-alignment': 'map',
        'icon-allow-overlap': true, 'icon-ignore-placement': true,
        visibility: userHeading === null ? 'none' : 'visible',
      },
    });
    onView(currentView());
  });
  map.on('moveend', () => onView(currentView()));
  map.on('rotate', () => onCamera(camera()));
  map.on('zoom', () => {
    element.classList.toggle('far', map.getZoom() < FAR_ZOOM);
  });
  map.on('zoomend', () => onCamera(camera()));
  map.on('mouseenter', 'places', () => { map.getCanvas().style.cursor = 'pointer'; });
  map.on('mouseleave', 'places', () => { map.getCanvas().style.cursor = ''; });
  map.on('click', (event: any) => {
    if (!map.getLayer('places')) return;
    // Dots are small, so a click within 10 px counts; the nearest one wins.
    const { x, y } = event.point;
    const hits = map.queryRenderedFeatures([[x - 10, y - 10], [x + 10, y + 10]], { layers: ['places', 'place-selected'] });
    const distance = (feature: any) => {
      const point = map.project(feature.geometry.coordinates);
      return Math.hypot(point.x - x, point.y - y);
    };
    const nearest = hits.sort((a: any, b: any) => distance(a) - distance(b))[0];
    if (nearest) onPlace(Number(nearest.properties.id));
  });
}

/** Called when the map turns or zooms, to update the compass and zoom buttons. */
export function onCameraChange(handler: (camera: Camera) => void) {
  onCamera = handler;
}

/** Shows (or, with null, removes) the you-are-here dot. */
export function showUserLocation(position: UserPosition | null) {
  userFeatures = position
    ? [{ type: 'Feature', geometry: { type: 'Point', coordinates: [position.lng, position.lat] }, properties: {} }]
    : [];
  userAccuracy = position?.accuracy ?? 0;
  userLat = position?.lat ?? 0;
  const source = map?.getSource('me');
  if (!source) return; // the load handler adds it
  source.setData({ type: 'FeatureCollection', features: userFeatures });
  map.setPaintProperty('me-accuracy', 'circle-radius', metersToPixels(userAccuracy, userLat));
}

/**
 * Turns the blue dot into an arrow pointing `heading` degrees clockwise from north,
 * or back into a dot with null.
 */
export function showUserHeading(heading: number | null) {
  userHeading = heading;
  if (!map?.getLayer('me-arrow')) return; // the load handler picks it up
  map.setLayoutProperty('me-dot', 'visibility', heading === null ? 'visible' : 'none');
  map.setLayoutProperty('me-arrow', 'visibility', heading === null ? 'none' : 'visible');
  if (heading !== null) map.setLayoutProperty('me-arrow', 'icon-rotate', heading);
}

const routeData = () => ({
  type: 'FeatureCollection',
  features: routeLine.length ? [{ type: 'Feature', geometry: { type: 'LineString', coordinates: routeLine }, properties: {} }] : [],
});

/** Draws a walking route ([lng, lat] points), or clears it with null. */
export function showRoute(points: [number, number][] | null) {
  routeLine = points ?? [];
  map?.getSource('route')?.setData(routeData());
}

/** Fits the current route on screen, clear of the buttons along the edges. */
export function fitRoute() {
  if (!map || routeLine.length < 2) return;
  map.setPadding(insets()); // in case the sheet is still sliding: fit above where it ends up
  const lngs = routeLine.map(([lng]) => lng);
  const lats = routeLine.map(([, lat]) => lat);
  map.fitBounds([[Math.min(...lngs), Math.min(...lats)], [Math.max(...lngs), Math.max(...lats)]], {
    padding: { top: 120, bottom: 110, left: 48, right: 80 }, maxZoom: 17, // clear of the buttons and credit
  });
}

/** Flies to the visitor and straightens the map: north up, no tilt. */
export function flyToUser(lat: number, lng: number) {
  map?.flyTo({ center: [lng, lat], zoom: Math.max(map.getZoom(), 16), bearing: 0, pitch: 0, padding: insets() });
}

/** The point the map is centered on (above the phone's sheet): under the "Suggest a location" pin. */
export function mapCenter() {
  const center = map?.getCenter() ?? { lat: BOSTON_COMMON[1], lng: BOSTON_COMMON[0] };
  return { lat: center.lat, lng: center.lng };
}

/** Turns the map north-up and flat again, without moving it. */
export function resetNorth() {
  map?.easeTo({ bearing: 0, pitch: 0 });
}

/**
 * Keeps the camera's center (and fitted routes) in the part of the map the phone's bottom sheet
 * leaves showing. Animated, the map glides with the sheet so whatever was centered stays centered.
 */
export function setBottomInset(pixels: number, animate = true) {
  if (pixels === bottomInset) return;
  bottomInset = pixels;
  if (!map) return; // mountMap applies it
  if (animate) map.easeTo({ padding: insets(), duration: 250 });
  else map.setPadding(insets());
}

/** Called with a place's id when its gray dot is clicked. */
export function onPlaceClick(handler: (id: number) => void) {
  onPlace = handler;
}

/** Called once the map is ready and after every pan or zoom. */
export function onViewChange(handler: (view: View) => void) {
  onView = handler;
}

/** Replaces the gray dots; the selected one is drawn larger in the app's blue. */
export function showPlaces(places: PlaceDot[], selected: number) {
  placeFeatures = places.map(place => ({
    type: 'Feature', geometry: { type: 'Point', coordinates: [place.lng, place.lat] }, properties: { id: place.id },
  }));
  selectedPlace = selected;
  const source = map?.getSource('places');
  if (!source) return; // the load handler adds them
  source.setData({ type: 'FeatureCollection', features: placeFeatures });
  map.setFilter('places', ['!', isSelected()]);
  map.setFilter('place-selected', isSelected());
}

/** Replaces the pins. They're buttons with data-station, so app.ts's click handler selects them. */
export function showPins(pins: Pin[], selected: number) {
  for (const marker of markers) marker.remove();
  markers = pins.map(pin => {
    const button = document.createElement('button');
    button.className = `pin ${pin.tone}${pin.id === selected ? ' selected' : ''}`;
    button.dataset.station = String(pin.id);
    button.setAttribute('aria-label', pin.label);
    button.innerHTML = pin.icon; // our own SVG from icons.ts, never user text

    // A zero-size wrapper sits on the point; the pin's own CSS puts its tip there.
    const wrapper = document.createElement('div');
    wrapper.className = 'map-pin';
    if (pin.id === selected) wrapper.style.zIndex = '2';
    wrapper.append(button);
    return new Marker({ element: wrapper, anchor: 'top-left' }).setLngLat([pin.lng, pin.lat]).addTo(map);
  });
}

export function focusOn(lat: number, lng: number) {
  map?.flyTo({ center: [lng, lat], zoom: Math.max(map.getZoom(), 15), padding: insets() });
}

export function zoomBy(direction: 1 | -1) {
  if (direction > 0) map?.zoomIn();
  else map?.zoomOut();
}
