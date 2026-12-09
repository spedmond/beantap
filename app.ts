import type { Station as SampleStation, Status, Kind } from './demo-data.js';
import {
  camera, fitRoute, fitSearchArea, flyToUser, focusOn, mapCenter, mapMovedByHand, mountMap, onCameraChange, setPicking, showPickedSpot, onPlaceClick, onViewChange, PLACES_MIN_ZOOM, resetNorth,
  setBottomInset, showPins, showPlaces, showRoute, showSearchArea, showUserHeading, showUserLocation, zoomBy, type Camera, type UserPosition, type View as MapView,
} from './map.js';
import { icon, type IconName } from './icons.js';

/** A station from /api/stations. Status, rating, neighborhood and hours aren't collected yet. */
type Station = Omit<SampleStation, 'x' | 'y' | 'status' | 'open'> & {
  lat: number; lng: number; seasonal: boolean; status?: Status; open?: boolean;
};
type ApiStation = { id: number; name: string; lat: number; lng: number; bottleFiller: boolean; fountain: boolean; seasonal: boolean;
  status?: 'working' | 'broken' | 'dirty' | 'missing' | null };
/** The database's report statuses as the site names them: a station reported missing shows as closed. */
const STATUS_NAMES: Record<NonNullable<ApiStation['status']>, Status> = {working:'Working', broken:'Broken', dirty:'Dirty', missing:'Closed'};
/** A place from /api/places that isn't a refill station (a gray dot on the map). */
type Place = { id: number; name: string; lat: number; lng: number; address: string | null; suggested: boolean };
/** GET /api/stats: refill access by neighborhood. */
type NeighborhoodStats = { name:string; population:number | null; stations:number; bottleFillers:number; perTenThousand:number | null; residentsPerStation:number | null };
type Stats = {
  stations:{ total:number; bottleFillers:number; fountains:number; both:number; seasonal:number; outsideNeighborhoods:number };
  population:{ total:number; year:number | null };
  perTenThousand:number | null;
  neighborhoods:NeighborhoodStats[];
  brokenReports:{ id:number; name:string; reports:number; lastReported:string }[];
};
/** GET /api/stations/:id/details. Days are 1 = Sunday … 7 = Saturday; sentBy is null for OpenStreetMap's hours. */
/** One day's hours. A day that opens and closes at 00:00 is closed. */
type DayTimes = { day:number; open:string | null; close:string | null; is24h:boolean };
type DayHours = DayTimes & { sentBy:string | null; sentAt:string | null };
type StationReview = { id:number; rating:number; comment:string | null; username:string; createdAt:string; hoursDays:number };
type StationDetails = { id:number; hours:DayHours[]; reviews:StationReview[] };
/** GET /api/me/reviews: the signed-in user's reviews. */
type MyReview = { id:number; stationId:number; stationName:string | null; rating:number; comment:string | null; createdAt:string; hoursDays:number };
/** A place or station the search bar found (GET /api/search). */
type SearchHit = { id: number; name: string; address: string | null; lat: number; lng: number; isStation: boolean; isAddress?: boolean };
/** "Stations within radius meters of label": found maps each station's id to its distance, null while loading. */
type NearSearch = { label: string; lat: number; lng: number; radius: number; found: Map<number, number> | null; loading: boolean };
/** The signed-in account, from /api/me, /api/auth/login or /api/auth/signup. */
type User = { id: number; username: string; email: string; role: string; createdAt: string };
/** Walking directions from /api/directions, to the location with id `to`. */
type WalkingRoute = { coordinates: [number, number][]; distance: number; duration: number; steps: {instruction:string; distance:number}[] };
/** What the API sends with an error status. */
type ApiError = { error?: string; fields?: Record<string, string[]> };

type View = 'map' | 'stats' | 'account' | 'saved';
type Modal = 'filters' | 'report' | 'review' | 'suggest' | 'suggest-place' | 'moderate' | 'login' | 'signup' | 'reset';
type Report = {name:string; status:Status; comment:string};
type Review = {name:string; comment:string; rating:number};
/** A suggestion waiting in the moderation queue (GET /api/submissions). */
type PendingSubmission = {
  id:number; submittedAt:string; submitter:string; notes:string | null; lat:number; lng:number;
  kind:Kind | null; hours:DayTimes[]; // what the suggester says it is, and the hours they sent
  place:{id:number; name:string | null; address:string | null; isNew:boolean; kind:'Bottle filler' | 'Fountain' | null} | null;
};

const main = document.querySelector<HTMLElement>('#main')!;
const dialog = document.querySelector<HTMLDialogElement>('#dialog')!;
const notice = document.querySelector<HTMLDivElement>('#notice')!;
const statusIcons: Record<Status, IconName> = {Working:'check', Broken:'close', Closed:'minus', Dirty:'alert'};
const kinds: Kind[] = ['Bottle filler','Fountain']; // the project covers water stations only
const statuses = Object.keys(statusIcons) as Status[];
const water = (station: Station) => station.kind === 'Bottle filler' || station.kind === 'Fountain';
const NORMAL_VIEW_KEY = 'refillmap-normal-view'; // remembered in this browser, for testing
const HIDE_PLACES_KEY = 'refillmap-hide-places'; // remembered in this browser
const state = {
  view:'map' as View, selected:0, place:null as Place | null, route:null as (WalkingRoute & {to:number}) | null, open:false, accessible:false, working:false,
  kind:'Water', minutes:0,
  hidePlaces:localStorage.getItem(HIDE_PLACES_KEY) === '1', // the gray dots, from Additional filters
  user:null as User | null, normalView:localStorage.getItem(NORMAL_VIEW_KEY) === '1', rating:0, reportStatus:'Working' as Status,
  saved:new Set<number>(), reports:[] as Report[], reviews:[] as Review[],
  queue:null as PendingSubmission[] | null, // the moderation queue; null while it loads
  near:null as NearSearch | null, // the search bar's place and radius
  stats:null as Stats | null,
  details:null as StationDetails | null, // the open station's hours and reviews
  myReviews:null as MyReview[] | null, // the Account page's list
};
let timer: number;
let opener: HTMLElement | null = null;
let stations: Station[] = [];
let loading = true;
let pinned: Station[] = []; // stations on the map in the current view
let focused = 0; // the station the map last flew to
let places: Place[] = []; // gray dots in the current map view
let placeRequest: AbortController | null = null;
let placeBox = ''; // the box the current places came from
// Signing in from a "Log in to suggest" button goes on to the suggestion: a gray dot's, or a new spot.
let resumeAfterSignIn: 'place' | 'spot' | 'review' | 'favorite' | null = null;
// "Suggest a location": they tap the map where the station is (spot), or tap a gray dot.
let placing = false;
let spot: {lat:number; lng:number} | null = null;
let queueProblem = ''; // why the moderation queue couldn't load
// The search bar. Its text and suggestions live here, so render() (which rebuilds the page) doesn't
// wipe a half-typed search.
let searchText = '';
let searchHits: SearchHit[] = [];
let searchFor: string | null = null; // the text searchHits answer
let searchFailed = false;
let searchOpen = false;
let searchActive = -1; // the highlighted suggestion
let searchTimer = 0;
let searchRequest: AbortController | null = null;
// Street addresses (GET /api/geocode), looked up when our own places may not cover the search:
// it has a house number, or few places matched.
let addressHits: SearchHit[] = [];
let addressFor: string | null = null; // the text addressHits answer
let addressPendingFor: string | null = null;
let addressFailed = false;
let addressesOff = false; // this server has no geocoding key
let addressRequest: AbortController | null = null;
let detailsFor = 0; // the station whose details were last asked for
let myReviewsFor = 0; // the user whose reviews were last asked for
let queueLoading = false;
let statsProblem = ''; // why the stats couldn't load
let statsLoading = false;
let statsTable = false; // the neighborhood chart shown as a table instead
/** The radius slider's range and step, in meters. */
const RADIUS = { min:100, max:2000, step:50 };
// On phones the list and details sit in a sheet over the map that can be pulled down out of the way.
const phone = matchMedia('(max-width: 720px)');
let sheetCollapsed = false;
let sheetDrag: { y: number; from: number; moved: boolean } | null = null;
let afterSheetDrag = false; // the click that ends a drag isn't a tap

// Distances are measured from the visitor once they share their location, else from downtown.
const origin = { lat: 42.355, lng: -71.0656, label: 'downtown Boston' };

type LocationStatus = 'off' | 'locating' | 'on' | 'denied' | 'unavailable';
type LocationProblem = 'denied' | 'unavailable';
const LOCATE_LABELS: Record<LocationStatus, string> = {
  off:'Show my location', locating:'Finding your location', on:'Center on my location',
  denied:'Location is blocked', unavailable:'Location unavailable',
};
const LOCATION_PROBLEMS: Record<LocationProblem, string> = {
  denied:'Location is blocked. Allow it in your browser’s settings to see where you are.',
  unavailable:'Couldn’t find your location. Try again in a moment.',
};
// Roughly the City of Boston. Outside it, the map doesn't fly away to the visitor.
const BOSTON = {south:42.2, west:-71.2, north:42.41, east:-70.95};
const inBoston = ({lat, lng}: {lat:number; lng:number}) =>
  lat >= BOSTON.south && lat <= BOSTON.north && lng >= BOSTON.west && lng <= BOSTON.east;
let locationStatus: LocationStatus = 'off';
let userPosition: UserPosition | null = null;
let watchId: number | null = null;
let waitingForFix: ((result: UserPosition | LocationProblem) => void)[] = [];
// Which way the visitor faces, for the arrow that replaces the blue dot during directions.
let routing = false; // a route is on the map
let compassHeading: number | null = null; // from the phone's compass
let gpsHeading: number | null = null; // from the GPS, only while walking
let compassEvent: 'deviceorientation' | 'deviceorientationabsolute' | null = null;
let headingFrame = 0;
let shownHeading: number | null = null;
/** Phone compasses point to magnetic north, about 14° west of true north in Boston (NOAA). */
const MAGNETIC_DECLINATION = -14;

function milesBetween(a: {lat:number; lng:number}, b: {lat:number; lng:number}) {
  const rad = Math.PI / 180;
  const h = Math.sin((b.lat - a.lat) * rad / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin((b.lng - a.lng) * rad / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.sqrt(h));
}

function measure() {
  for (const station of stations) station.miles = Number(milesBetween(origin, station).toFixed(1));
}

async function loadStations() {
  try {
    const response = await fetch('/api/stations');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json() as { stations: ApiStation[] };
    stations = body.stations.map(s => ({
      id:s.id, name:s.name, lat:s.lat, lng:s.lng, seasonal:s.seasonal,
      kind:s.bottleFiller ? 'Bottle filler' : 'Fountain',
      status:s.status ? STATUS_NAMES[s.status] : undefined, // the latest report (station_status view)
      neighborhood:'', miles:0, rating:0, accessible:false, brokenReports:0,
    }));
    measure();
  } catch {
    notify("Couldn't load stations. Is the server running?");
  }
  loading = false;
  render();
}

/** Admins and moderators. */
const isStaff = () => state.user?.role === 'admin' || state.user?.role === 'moderator';
/** Whether to show admin tools: staff see them unless they've switched to the normal view to test. */
const staffView = () => isStaff() && !state.normalView;

/** The gray dots to draw: all of them, or only the open one when they're hidden. */
const visiblePlaces = () => state.hidePlaces ? places.filter(place => place.id === state.place?.id) : places;

/** Loads the places in view once the map is zoomed in far enough to show them. */
async function loadPlaces(view: MapView) {
  if (view.zoom < PLACES_MIN_ZOOM) return; // the dots are hidden; keep the last ones for zooming back in
  placeRequest?.abort();
  placeRequest = new AbortController();
  const bbox = [view.west, view.south, view.east, view.north].map(n => n.toFixed(5)).join(',');
  if (bbox === placeBox) return; // re-rendering resizes the map, which reports the same view again
  try {
    const response = await fetch(`/api/places?bbox=${bbox}`, {signal:placeRequest.signal});
    if (!response.ok) return;
    places = (await response.json() as { places: Place[] }).places;
    placeBox = bbox;
    showPlaces(visiblePlaces(), state.place?.id ?? 0);
  } catch {
    // Aborted by a newer pan, or the server is unreachable (loadStations already says so).
  }
}

function selectPlace(id: number) {
  const place = places.find(item => item.id === id);
  if (!place) return;
  const picking = placing;
  placing = false;
  spot = null;
  Object.assign(state, {view:'map', selected:0, place, route:state.route?.to === id ? state.route : null});
  resumeAfterSignIn = null;
  sheetCollapsed = false; // show what they picked
  render();
  // Picking a spot to suggest and they tapped a place on the map: suggest that place.
  if (picking) {
    if (place.suggested) notify('Someone already suggested this place. A moderator will look at it.');
    else openModal('suggest-place');
    return;
  }
  main.querySelector<HTMLElement>('.back')?.focus();
}

/** Sends "this place has a refill station" for a moderator to review. */
async function suggestPlace(form: HTMLFormElement) {
  const place = state.place;
  if (!place) return;
  const error = form.querySelector<HTMLElement>('#form-error')!;
  const data = new FormData(form);
  const hours = hoursFromForm(data);
  if (typeof hours === 'string') {
    error.textContent = hours;
    error.hidden = false;
    return;
  }
  const done = setBusy(form.querySelector<HTMLButtonElement>('button[type=submit]'), 'Sending…');
  try {
    const response = await fetch(`/api/places/${place.id}/suggestions`, {
      method:'POST', headers:{'content-type':'application/json'},
      body:JSON.stringify({kind:data.get('kind'), notes:String(data.get('notes') ?? '').trim() || undefined, hours:hours.length ? hours : undefined}),
    });
    const result = await response.json().catch(() => ({})) as ApiError;
    if (response.status === 401) state.user = null;
    if (response.ok || response.status === 409) place.suggested = response.ok || /already suggested/.test(result.error ?? '');
    if (!response.ok) {
      error.textContent = response.status === 401 ? 'Your session ended. Log in again to suggest it.' : problem(result, response.status);
      error.hidden = false;
      return;
    }
    dialog.close();
    render();
    notify('Thanks! A moderator will review your suggestion.');
  } catch {
    error.textContent = 'Couldn’t reach the server. Is it running?';
    error.hidden = false;
  } finally {
    done();
  }
}

/** "Suggest a location": they tap the map where the refill station is (or a gray dot, to suggest that place). */
function startPlacing() {
  if (!state.user) {
    resumeAfterSignIn = 'spot';
    openModal('login');
    return;
  }
  Object.assign(state, {view:'map', selected:0, place:null, route:null});
  placing = true;
  spot = null;
  sheetCollapsed = true; // on a phone, give the map the screen
  render();
  // Street level, where they are if we know (they're usually standing at the spot).
  const here = userPosition && inBoston(userPosition) ? userPosition : mapCenter();
  flyToUser(here.lat, here.lng);
  main.querySelector<HTMLElement>('[data-action="use-spot"]')?.focus({preventScroll:true});
}

/** A tap on the map while picking: that's the spot (tap again to move it). */
function pickSpot(point: {lat:number; lng:number}) {
  if (!inBoston(point)) return notify('Pick a spot in Boston: RefillMap covers the city.');
  spot = point;
  render();
  main.querySelector<HTMLElement>('[data-action="use-spot"]')?.focus({preventScroll:true});
}

/** Sends a new spot (the one they picked on the map) for a moderator to review. */
async function suggestSpot(form: HTMLFormElement) {
  const error = form.querySelector<HTMLElement>('#form-error')!;
  const show = (message: string) => { error.textContent = message; error.hidden = false; };
  if (!spot) return show('Put the pin on the map first.');
  const data = new FormData(form);
  const text = (key: string) => String(data.get(key) ?? '').trim();
  const hours = hoursFromForm(data);
  if (typeof hours === 'string') return show(hours);
  const done = setBusy(form.querySelector<HTMLButtonElement>('button[type=submit]'), 'Sending…');
  try {
    const response = await fetch('/api/submissions', {
      method:'POST', headers:{'content-type':'application/json'},
      body:JSON.stringify({name:text('name'), kind:text('kind'), address:text('address') || undefined,
        notes:text('notes') || undefined, hours:hours.length ? hours : undefined, lat:spot.lat, lng:spot.lng}),
    });
    const result = await response.json().catch(() => ({})) as ApiError;
    if (response.status === 401) state.user = null;
    if (!response.ok) return show(response.status === 401 ? 'Your session ended. Log in again to send it.' : problem(result, response.status));
    placing = false;
    spot = null;
    dialog.close();
    render();
    notify('Thanks! A moderator will check it before it shows on the map.');
  } catch {
    show('Couldn’t reach the server. Is it running?');
  } finally {
    done();
  }
}

/** Opens the moderation queue and loads what's waiting. */
function openQueue() {
  state.queue = null;
  queueProblem = '';
  openModal('moderate');
  void loadQueue();
}

async function loadQueue() {
  queueLoading = true;
  try {
    const response = await fetch('/api/submissions');
    const body = await response.json().catch(() => ({})) as ApiError & { submissions?: PendingSubmission[] };
    state.queue = body.submissions ?? [];
    queueProblem = response.ok ? '' : problem(body, response.status);
  } catch {
    state.queue = [];
    queueProblem = 'Couldn’t reach the server. Is it running?';
  }
  queueLoading = false;
  if (dialog.open && dialog.querySelector('[data-form="moderate"]')) openModal('moderate');
  else if (state.view === 'account') render(); // the count on the Account page
}

/** The Account page's list of the user's reviews. */
async function loadMyReviews() {
  try {
    const response = await fetch('/api/me/reviews');
    state.myReviews = response.ok ? (await response.json() as { reviews: MyReview[] }).reviews : [];
  } catch {
    state.myReviews = [];
  }
  if (state.view === 'account') render();
}

/** One suggestion in the queue: what and where, the type and hours sent, the type to approve it as, and the two decisions. */
function queueEntry(item: PendingSubmission) {
  const place = item.place;
  const when = new Date(item.submittedAt).toLocaleDateString('en-US', {month:'short', day:'numeric'});
  const type = item.kind ?? place?.kind ?? 'Bottle filler';
  const said = item.kind ? KIND_CHOICES.find(([value]) => value === item.kind)![1] : '';
  const byDay = new Map(item.hours.map(h => [h.day, h]));
  return `<div class="panel queue-item">
    <h3>${safe(place?.name ?? 'A place that’s no longer listed')}</h3>
    <p class="muted">${place?.isNew ? 'New spot' : 'Place on the map'} · suggested by ${safe(item.submitter)} · ${when}</p>
    ${place?.address ? `<p>${safe(place.address)}</p>` : ''}
    ${said ? `<p>${icon('drop', {size:14})}<span>They say it’s a <strong>${said.toLowerCase()}</strong>.</span></p>` : ''}
    ${item.hours.length ? `<div class="queue-hours"><p>${icon('clock', {size:14})}<span>Opening hours they sent</span></p>
      <dl class="week">${WEEK.filter(([day]) => byDay.has(day)).map(([day, name]) => `<div><dt>${name}</dt><dd>${dayLine(byDay.get(day), '')}</dd></div>`).join('')}</dl></div>` : ''}
    ${item.notes ? `<p>“${safe(item.notes)}”</p>` : ''}
    <a class="link-out" href="https://www.google.com/maps/search/?api=1&amp;query=${item.lat},${item.lng}" target="_blank" rel="noopener">Check the spot on Google Maps</a>
    ${place ? `<label>Approve as<select data-kind-for="${item.id}">${KIND_CHOICES.map(([kind, label]) => `<option value="${kind}"${kind === type ? ' selected' : ''}>${label}</option>`).join('')}</select></label>` : ''}
    <div class="actions">${place ? `<button type="button" class="primary" data-approve="${item.id}">${icon('check')}Approve</button>` : ''}<button type="button" data-reject="${item.id}">Reject</button></div>
  </div>`;
}

/** Approves or rejects a suggestion. Approved ones show up on the map right away. */
async function decide(id: number, decision: 'approve' | 'reject', button: HTMLButtonElement) {
  const item = state.queue?.find(entry => entry.id === id);
  const kind = dialog.querySelector<HTMLSelectElement>(`[data-kind-for="${id}"]`)?.value;
  const done = setBusy(button, decision === 'approve' ? 'Approving…' : 'Rejecting…');
  try {
    const response = await fetch(`/api/submissions/${id}/${decision}`, {
      method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(decision === 'approve' ? {kind} : {}),
    });
    const result = await response.json().catch(() => ({})) as ApiError;
    // 409: another moderator got there first. Either way it leaves the queue.
    if (!response.ok && response.status !== 409) {
      done();
      return notify(problem(result, response.status));
    }
    state.queue = (state.queue ?? []).filter(entry => entry.id !== id);
    openModal('moderate');
    dialog.querySelector<HTMLElement>('.close')?.focus();
    notify(!response.ok ? problem(result, response.status) : decision === 'approve' ? 'Approved. It’s on the map now.' : 'Rejected.');
    if (response.ok && decision === 'approve') {
      places = places.filter(dot => dot.id !== item?.place?.id); // a gray dot that's now a station
      void loadStations();
    }
  } catch {
    done();
    notify('Couldn’t reach the server. Is it running?');
  }
}

/** Signs the visitor back in from their login cookie, if they have one. */
async function loadUser() {
  try {
    const response = await fetch('/api/me');
    if (!response.ok) return; // 401: not signed in
    state.user = (await response.json() as { user: User }).user;
    await loadFavorites();
    if (state.view === 'account') render();
  } catch {
    // The stations request already says when the server can't be reached.
  }
}

/** The signed-in user's saved stations (the hearts), from the database. */
async function loadFavorites() {
  try {
    const response = await fetch('/api/me/favorites');
    if (!response.ok) return;
    state.saved = new Set((await response.json() as { favorites: number[] }).favorites);
    render();
  } catch {
    // The stations request already says when the server can't be reached.
  }
}

/** Saves or unsaves a station: the heart changes at once, and changes back if the server says no. */
async function setFavorite(id: number, on: boolean) {
  if (!state.user) {
    resumeAfterSignIn = 'favorite';
    openModal('login');
    return;
  }
  if (on) state.saved.add(id);
  else state.saved.delete(id);
  render();
  try {
    const response = await fetch(`/api/me/favorites/${id}`, {method:on ? 'PUT' : 'DELETE'});
    if (response.ok) return;
    if (response.status === 401) state.user = null;
    notify(response.status === 401 ? 'Your session ended. Log in again to save stations.' : problem(await response.json().catch(() => ({})) as ApiError, response.status));
  } catch {
    notify('Couldn’t reach the server. Is it running?');
  }
  if (on) state.saved.delete(id);
  else state.saved.add(id);
  render();
}

/** The API's own words for what went wrong, e.g. "That username is taken." */
function problem(body: ApiError, status: number) {
  const fields = Object.values(body.fields ?? {}).flat();
  if (fields.length) return fields.join(' ');
  if (body.error) return body.error;
  return status === 429 ? 'Too many attempts. Try again later.' : 'Something went wrong. Try again.';
}

/** Logs in or creates the account. The server sets the login cookie; the dialog stays open on errors. */
async function signIn(form: HTMLFormElement, mode: 'login' | 'signup') {
  const data = new FormData(form);
  const text = (key: string) => String(data.get(key) ?? '').trim();
  const password = String(data.get('password') ?? ''); // not trimmed: spaces can be part of it
  const body = mode === 'signup' ? {username:text('username'), email:text('email'), password} : {login:text('login'), password};
  const error = form.querySelector<HTMLElement>('#form-error')!;
  const done = setBusy(form.querySelector<HTMLButtonElement>('button[type=submit]'), mode === 'signup' ? 'Creating account…' : 'Logging in…');
  try {
    const response = await fetch(`/api/auth/${mode}`, {
      method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body),
    });
    const result = await response.json().catch(() => ({})) as ApiError & { user?: User };
    if (!response.ok || !result.user) {
      error.textContent = problem(result, response.status);
      error.hidden = false;
      return;
    }
    state.user = result.user;
    dialog.close();
    render();
    notify(mode === 'signup' ? `Welcome, ${result.user.username}! Your account is ready.` : `Signed in as ${result.user.username}.`);
    await loadFavorites();
    if (resumeAfterSignIn === 'favorite' && current()) void setFavorite(current()!.id, true);
    else if (resumeAfterSignIn === 'place' && state.place && !state.place.suggested) openModal('suggest-place');
    else if (resumeAfterSignIn === 'spot') startPlacing();
    else if (resumeAfterSignIn === 'review' && current()) openModal('review');
    resumeAfterSignIn = null;
  } catch {
    error.textContent = 'Couldn’t reach the server. Is it running?';
    error.hidden = false;
  } finally {
    done();
  }
}

async function signOut() {
  const done = setBusy(main.querySelector<HTMLButtonElement>('[data-action="logout"]'), 'Signing out…');
  try {
    const response = await fetch('/api/auth/logout', {method:'POST'});
    if (!response.ok && response.status !== 401) throw new Error(`HTTP ${response.status}`);
    state.user = null;
    state.saved = new Set();
    state.myReviews = null;
    myReviewsFor = 0;
    render();
    notify('Signed out.');
    main.querySelector<HTMLElement>('h1')?.focus();
  } catch {
    done();
    notify('Couldn’t sign out. Try again.');
  }
}

function settleFix(result: UserPosition | LocationProblem) {
  for (const resolve of waitingForFix.splice(0)) resolve(result);
}

function setLocationStatus(status: LocationStatus) {
  locationStatus = status;
  syncMapControls();
}

/** Measures distances from the visitor, re-sorting the list once they've moved about 50 m. */
function moveOrigin(position: UserPosition) {
  const moved = origin.label !== 'you' || milesBetween(origin, position) > 0.03;
  Object.assign(origin, {lat:position.lat, lng:position.lng, label:'you'});
  if (!moved) return;
  measure();
  if (state.view === 'map' && !state.selected && !state.place) render();
}

/**
 * Starts watching the visitor's location (the browser asks the first time) and resolves with the
 * first fix. The position stays in the browser: distances and the blue dot are worked out here.
 */
function startLocation(): Promise<UserPosition | LocationProblem> {
  if (!('geolocation' in navigator)) {
    setLocationStatus('unavailable');
    return Promise.resolve('unavailable');
  }
  // Already watching with a fix: that's the answer (a still device may not report again soon).
  if (watchId !== null && userPosition) return Promise.resolve(userPosition);
  const next = new Promise<UserPosition | LocationProblem>(resolve => waitingForFix.push(resolve));
  if (watchId === null) {
    setLocationStatus('locating');
    watchId = navigator.geolocation.watchPosition(
      fix => {
        userPosition = {lat:fix.coords.latitude, lng:fix.coords.longitude, accuracy:fix.coords.accuracy};
        const {heading, speed} = fix.coords; // NaN or null when standing still
        gpsHeading = heading !== null && !Number.isNaN(heading) && (speed ?? 0) > 0.5 ? heading : null;
        showUserLocation(userPosition);
        if (routing) drawRoute(); // the line follows the dot
        syncHeading();
        setLocationStatus('on');
        moveOrigin(userPosition);
        settleFix(userPosition);
      },
      error => {
        if (error.code === error.PERMISSION_DENIED) {
          if (watchId !== null) navigator.geolocation.clearWatch(watchId);
          watchId = null;
          userPosition = null;
          showUserLocation(null);
          setLocationStatus('denied');
          settleFix('denied');
        } else {
          // Timeouts and lost signal: keep watching, but say so if there's no fix yet.
          if (locationStatus !== 'on') setLocationStatus('unavailable');
          settleFix('unavailable');
        }
      },
      {enableHighAccuracy:true, maximumAge:10_000, timeout:20_000},
    );
  }
  return next;
}

async function locateMe() {
  const result = await startLocation();
  if (typeof result === 'string') return notify(LOCATION_PROBLEMS[result]);
  if (!inBoston(result)) return notify('You’re outside Boston, so the map stays on the city.');
  flyToUser(result.lat, result.lng);
}

const locateIcon = () => locationStatus === 'locating' ? '<span class="spinner" aria-hidden="true"></span>'
  : icon(locationStatus === 'on' ? 'locateFixed' : locationStatus === 'off' ? 'locate' : 'locateOff');

/** Updates the map buttons in place: the locate state, the compass needle and the zoom limits. */
function syncMapControls(view: Camera = camera()) {
  const locate = main.querySelector<HTMLButtonElement>('[data-action="locate"]');
  if (locate) {
    locate.innerHTML = locateIcon();
    locate.setAttribute('aria-label', LOCATE_LABELS[locationStatus]);
    locate.title = LOCATE_LABELS[locationStatus];
  }
  main.querySelector<SVGElement>('[data-action="north"] .icon')?.style.setProperty('transform', `rotate(${-view.bearing}deg)`);
  const zoomIn = main.querySelector<HTMLButtonElement>('[data-action="zoom-in"]');
  const zoomOut = main.querySelector<HTMLButtonElement>('[data-action="zoom-out"]');
  if (zoomIn) zoomIn.disabled = view.atMaxZoom;
  if (zoomOut) zoomOut.disabled = view.atMinZoom;
}

const normalize = (degrees: number) => ((degrees % 360) + 360) % 360;
const angleBetween = (a: number, b: number) => Math.abs(normalize(a - b + 180) - 180);

function onOrientation(event: DeviceOrientationEvent) {
  const ios = (event as DeviceOrientationEvent & { webkitCompassHeading?: number }).webkitCompassHeading;
  // iPhones give a compass heading; Android gives alpha, which turns the other way from north.
  const magnetic = typeof ios === 'number' && !Number.isNaN(ios) ? ios
    : event.absolute && event.alpha !== null ? 360 - event.alpha : null;
  if (magnetic === null) return;
  // Both are measured from the top of the phone held upright, so add the screen's rotation.
  compassHeading = normalize(magnetic + (screen.orientation?.angle ?? 0) + MAGNETIC_DECLINATION);
  if (!headingFrame) headingFrame = requestAnimationFrame(syncHeading);
}

/** Starts listening to the compass. Browsers that ask permission first only allow it straight from a tap. */
function startCompass() {
  if (compassEvent || typeof DeviceOrientationEvent === 'undefined') return;
  const listen = (name: 'deviceorientation' | 'deviceorientationabsolute') => {
    if (compassEvent) return;
    compassEvent = name;
    window.addEventListener(name, onOrientation);
  };
  // Chrome's plain 'deviceorientation' doesn't know where north is; its 'absolute' twin does.
  // Safari only has the plain one, with webkitCompassHeading on it.
  const best = 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation';
  const ask = (DeviceOrientationEvent as unknown as { requestPermission?: () => Promise<string> }).requestPermission;
  if (typeof ask === 'function') {
    ask.call(DeviceOrientationEvent).then(answer => { if (answer === 'granted') listen(best); }).catch(() => {});
  } else {
    listen(best);
  }
}

function stopCompass() {
  if (!compassEvent) return;
  window.removeEventListener(compassEvent, onOrientation);
  compassEvent = null;
  compassHeading = null;
}

/** A [lng, lat] point as meters east (x) and north (y) of `from`; flat is close enough across a walk. */
function offsetFrom(from: {lat:number; lng:number}, [lng, lat]: [number, number]) {
  const x = (lng - from.lng) * 111_320 * Math.cos((from.lat * Math.PI) / 180);
  const y = (lat - from.lat) * 110_574;
  return {x, y, meters: Math.hypot(x, y)};
}

/**
 * The routing service starts and ends a route on the nearest path, which can be several meters
 * from the blue dot and from the pin. So the line is drawn from the dot to the nearest point on
 * the route (once they're walking, that also drops the part behind them), and on to the pin.
 */
function routeFromHere(line: [number, number][], from: UserPosition): [number, number][] {
  let best = {meters: Infinity, index: 0, point: line[0]};
  for (let i = 0; i < line.length - 1; i++) {
    const a = offsetFrom(from, line[i]), b = offsetFrom(from, line[i + 1]);
    const dx = b.x - a.x, dy = b.y - a.y;
    const length2 = dx * dx + dy * dy;
    // How far along a→b the closest point to `from` (the origin here) lies, kept on the segment.
    const t = length2 ? Math.max(0, Math.min(1, -(a.x * dx + a.y * dy) / length2)) : 0;
    const meters = Math.hypot(a.x + t * dx, a.y + t * dy);
    if (meters < best.meters) {
      const [[lng1, lat1], [lng2, lat2]] = [line[i], line[i + 1]];
      best = {meters, index: i, point: [lng1 + t * (lng2 - lng1), lat1 + t * (lat2 - lat1)]};
    }
  }
  return [[from.lng, from.lat], best.point, ...line.slice(best.index + 1)];
}

/** The route's [lng, lat] points, finished at the station or place itself. */
function routePoints(): [number, number][] {
  const target = current() ?? state.place;
  const points = state.route?.coordinates ?? [];
  return target ? [...points, [target.lng, target.lat]] : points;
}

/** Draws the open station's or place's route, from the blue dot when there is one to the pin. */
function drawRoute() {
  const line = routing ? routePoints() : null;
  showRoute(line && userPosition ? routeFromHere(line, userPosition) : line);
}

/** Without a compass or movement: the way the route goes from here, about 10 m ahead. */
function routeHeading(from: UserPosition): number | null {
  const line = routePoints();
  if (!line.length) return null;
  const offsets = routeFromHere(line, from).slice(1).map(point => offsetFrom(from, point));
  const ahead = offsets.find(point => point.meters >= 10) ?? offsets[offsets.length - 1];
  if (ahead.meters < 2) return null; // already there
  return normalize((Math.atan2(ahead.x, ahead.y) * 180) / Math.PI);
}

/**
 * During directions the blue dot becomes an arrow: the way the phone faces if it has a compass,
 * else the way they're walking, else the way the route goes. Small wobbles (under 2°) are skipped.
 */
function syncHeading() {
  headingFrame = 0;
  const heading = routing && userPosition ? compassHeading ?? gpsHeading ?? routeHeading(userPosition) : null;
  if (heading === shownHeading) return;
  if (heading !== null && shownHeading !== null && angleBetween(heading, shownHeading) < 2) return;
  shownHeading = heading;
  showUserHeading(heading);
}

const googleMapsUrl = (to: {lat:number; lng:number}) =>
  `https://www.google.com/maps/dir/?api=1&destination=${to.lat},${to.lng}&travelmode=walking`;

/** "8 min walk", "1 hr 5 min walk". */
function walkTime(seconds: number) {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} min walk`;
  return minutes % 60 ? `${Math.floor(minutes / 60)} hr ${minutes % 60} min walk` : `${minutes / 60} hr walk`;
}

/** US units: feet under a tenth of a mile, then miles. */
function walkDistance(meters: number) {
  const miles = meters / 1609.344;
  if (miles < 0.1) return `${Math.max(10, Math.round(meters * 3.28084 / 10) * 10)} ft`;
  return `${miles < 10 ? miles.toFixed(1) : Math.round(miles)} mi`;
}

/** Walking directions from the visitor to the open station or place, drawn on our map. */
async function getDirections() {
  const target = current() ?? state.place;
  if (!target) return;
  startCompass(); // for the heading arrow; must run inside the tap, before anything waits
  const done = setBusy(main.querySelector<HTMLButtonElement>('[data-action="directions"]'), 'Finding a route…');
  const where = await startLocation();
  if (typeof where === 'string') {
    done();
    return notify(`Directions start from where you are. ${LOCATION_PROBLEMS[where]}`);
  }
  try {
    const response = await fetch(`/api/directions?from=${where.lat.toFixed(6)},${where.lng.toFixed(6)}&to=${target.id}`);
    const body = await response.json().catch(() => ({})) as ApiError & { route?: WalkingRoute; reason?: string };
    done();
    // No routing key on this server: hand over to Google Maps, as before.
    if (response.status === 503 && body.reason === 'not_configured') {
      window.open(googleMapsUrl(target), '_blank', 'noopener');
      return;
    }
    if (!response.ok || !body.route) return notify(body.error ?? 'Couldn’t get directions. Try again in a moment.');
    if ((current() ?? state.place)?.id !== target.id) return; // they moved on while it loaded
    state.route = {...body.route, to:target.id};
    render();
    if (phone.matches) {
      // On a phone the open sheet leaves little map: slide it down to show the route (steps are a pull away).
      setSheet(true);
      main.querySelector<HTMLElement>('.sheet-handle')?.focus({preventScroll:true});
    } else {
      main.querySelector<HTMLElement>('.route')?.focus({preventScroll:true}); // keep the map with the route in view
    }
    fitRoute();
  } catch {
    done();
    notify('Couldn’t reach the server. Is it running?');
  }
}

/** The route summary and turn-by-turn steps, under the open station's or place's buttons. */
function routePanel(target: {id:number; lat:number; lng:number}) {
  const route = state.route;
  if (route?.to !== target.id) return '';
  return `<section class="route" tabindex="-1" aria-label="Walking directions">
    <div class="spread"><p><strong>${walkTime(route.duration)}</strong> <span class="muted">· ${walkDistance(route.distance)}</span></p>
      <button class="link" data-action="end-route">End directions</button></div>
    ${route.steps.length ? `<ol class="steps">${route.steps.map(step =>
      `<li><span>${safe(step.instruction)}</span><span class="muted">${step.distance ? walkDistance(step.distance) : ''}</span></li>`).join('')}</ol>` : ''}
    <a class="link-out" href="${googleMapsUrl(target)}" target="_blank" rel="noopener">Open in Google Maps</a>
  </section>`;
}

/** Shows a spinner and a "…ing" label on a button while it waits. Returns a function that undoes it. */
function setBusy(button: HTMLButtonElement | null, label: string) {
  if (!button) return () => {};
  const before = button.innerHTML;
  button.disabled = true;
  button.innerHTML = `<span class="spinner" aria-hidden="true"></span>${label}`;
  return () => {
    if (!button.isConnected) return;
    button.disabled = false;
    button.innerHTML = before;
  };
}

function safe(value: string) {
  const span = document.createElement('span');
  span.textContent = value;
  return span.innerHTML.replaceAll('"','&quot;').replaceAll("'",'&#39;');
}

function notify(message: string) {
  clearTimeout(timer);
  notice.textContent = message;
  notice.hidden = false;
  timer = window.setTimeout(() => { notice.hidden = true; }, 4500);
}

function chip(status?: Status) {
  if (!status) return '<span class="chip unreported">No reports yet</span>';
  return `<span class="chip ${status.toLowerCase()}">${icon(statusIcons[status], {size:12})}${status}</span>`;
}

const meters = (m: number) => m < 1000 ? `${m} m` : `${Number((m / 1000).toFixed(1))} km`;
/** From the searched place when there is one (about 80 m a minute on foot), else from the visitor. */
const distance = (station: Station) => {
  const away = state.near?.found?.get(station.id);
  if (away !== undefined) return `${meters(away)} · ${away < 40 ? 'under 1' : Math.round(away / 80)} min walk`;
  return `${station.miles} mi · ${Math.max(1, Math.round(station.miles * 20))} min walk`;
};
const stars = (rating: number) =>
  `<span class="rating" aria-label="${rating} out of 5 stars">${[1,2,3,4,5].map(n => icon('star', {size:14, filled:n <= rating})).join('')}</span>`;

/** "Seasonal", "Fountain · Seasonal": skips what isn't known yet, and the kind when the name already says it. */
function describe(station: Station) {
  const kind = station.name.startsWith(station.kind) ? '' : station.kind;
  return [station.neighborhood, kind, station.seasonal ? 'Seasonal' : ''].filter(Boolean).join(' · ');
}

function current() {
  return stations.find(station => station.id === state.selected);
}

function visibleStations() {
  const found = state.near?.found;
  return stations.filter(station =>
    (!state.near || found?.has(station.id)) &&
    (state.kind === 'All' || (state.kind === 'Water' ? water(station) : state.kind === station.kind)) &&
    (!state.open || station.open !== false) && // no hours in the data yet, so nothing is known closed
    (!state.accessible || station.accessible) &&
    (!state.working || station.status === 'Working') &&
    (!state.minutes || station.miles * 20 <= state.minutes) // 20 minutes a mile, as the list's walk times
  ).sort((a,b) => found ? found.get(a.id)! - found.get(b.id)! : a.miles - b.miles);
}

function stationCard(station: Station) {
  // The list only shows a status once someone has reported one; "no reports" on every card is noise.
  return `<button class="station ${state.selected === station.id ? 'active' : ''}" data-station="${station.id}">
    <span class="station-title">${safe(station.name)}</span>
    <span class="station-meta">${[describe(station), distance(station)].filter(Boolean).join(' · ')}</span>
    ${station.status ? chip(station.status) : ''}
  </button>`;
}

const skeletonCards = () => Array.from({length:6}, () =>
  '<div class="station skeleton" aria-hidden="true"><span class="bone title"></span><span class="bone meta"></span></div>').join('');

/** The "Suggest a location" pin: its tip marks the spot. */
const PIN = `<svg width="36" height="46" viewBox="0 0 36 46"><path d="M18 44.5S33 29 33 18A15 15 0 0 0 3 18c0 11 15 26.5 15 26.5Z" fill="#086887" stroke="#fff" stroke-width="2.5"/><circle cx="18" cy="18" r="5.5" fill="#fff"/></svg>`;

function mapPanel(items: Station[]) {
  pinned = items; // render() puts these on the map
  // Station type (bottle fillers, fountains) lives in Additional filters; the count shows when any are on.
  const filtersOn = [state.kind !== 'Water', state.minutes > 0, state.accessible, state.working, state.hidePlaces].filter(Boolean).length;
  return `<section class="map ${placing ? 'placing' : ''}" aria-label="Map of Boston">
    <div class="map-canvas"></div>
    ${placing ? '' : `${state.view === 'map' ? searchBar() : ''}<div class="map-tools">
      <button class="primary" data-action="nearest">${icon('drop')}Nearest water</button>
      <button data-action="open" aria-pressed="${state.open}">${icon('clock')}Open now</button>
      <button data-modal="filters" class="${filtersOn ? 'on' : ''}" aria-label="Additional filters${filtersOn ? `, ${filtersOn} on` : ''}">${icon('filters')}Additional filters${filtersOn ? `<span class="count" aria-hidden="true">${filtersOn}</span>` : ''}</button>
    </div>`}
    <div class="map-controls">
      <button class="round" data-action="north" aria-label="Turn the map north-up" title="Turn the map north-up">${icon('north')}</button>
      <button class="round" data-action="locate" aria-label="${LOCATE_LABELS[locationStatus]}" title="${LOCATE_LABELS[locationStatus]}">${locateIcon()}</button>
      <div class="zooms">
        <button data-action="zoom-in" aria-label="Zoom in" title="Zoom in">${icon('zoomIn')}</button>
        <button data-action="zoom-out" aria-label="Zoom out" title="Zoom out">${icon('zoomOut')}</button>
      </div>
    </div>
    ${placing ? `<div class="placing-bar" role="group" aria-label="Choose the spot">
      <p role="status"><strong>${spot ? 'Got it. Tap again to move it, or use this spot.' : 'Tap the map where the refill station is.'}</strong>
        <span class="muted">${spot || state.hidePlaces ? '' : 'Or tap a gray dot to suggest that place.'}</span></p>
      <div class="actions"><button data-action="cancel-placing">Cancel</button><button class="primary" data-action="use-spot" ${spot ? '' : 'disabled'}>${icon('check')}Use this spot</button></div>
    </div>` : ''}
  </section>`;
}

/** The week as Boston reads it, Monday first. Values are the database's days (1 = Sunday). */
const WEEK: [number, string][] = [[2,'Monday'],[3,'Tuesday'],[4,'Wednesday'],[5,'Thursday'],[6,'Friday'],[7,'Saturday'],[1,'Sunday']];
/** "07:00" → "7 AM", "21:30" → "9:30 PM". */
function clock(time: string) {
  const [h, m] = time.split(':').map(Number);
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'AM' : 'PM'}`;
}
/** A day stored as 00:00–00:00 is closed (a user said so); a day with no row isn't known. */
const isClosedDay = (hours: DayTimes) => !hours.is24h && hours.open === hours.close;
/**
 * A day's line. A day with no row is closed when OpenStreetMap gave the station's hours (its "Mo-Fr"
 * means closed on weekends), and just not listed when only users have sent some.
 */
const dayLine = (hours: DayTimes | undefined, missing: string) =>
  !hours ? missing : isClosedDay(hours) ? 'Closed' : hours.is24h ? 'Open 24 hours' : `${clock(hours.open!)} – ${clock(hours.close!)}`;
const missingDay = (all: DayHours[]) => all.some(h => !h.sentBy) ? 'Closed' : 'Not listed';

/** Today in Boston, as the database numbers days, and minutes past midnight. */
function bostonNow() {
  const parts = new Intl.DateTimeFormat('en-US', {timeZone:'America/New_York', weekday:'short', hour:'2-digit', minute:'2-digit', hourCycle:'h23'}).formatToParts(new Date());
  const get = (type: string) => parts.find(part => part.type === type)!.value;
  const day = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(get('weekday')) + 1;
  return {day, minutes: Number(get('hour')) * 60 + Number(get('minute'))};
}
const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

/** "Open now · until 9 PM", "Closed now · opens 7 AM", from today's hours (and last night's, past midnight). */
function openStatus(hours: DayHours[]) {
  const {day, minutes} = bostonNow();
  const today = hours.find(h => h.day === day);
  const yesterday = hours.find(h => h.day === (day === 1 ? 7 : day - 1));
  if (today?.is24h) return 'Open 24 hours today';
  // Last night's hours that run past midnight (close before open) still count this morning.
  if (yesterday && !yesterday.is24h && minutesOf(yesterday.close!) < minutesOf(yesterday.open!) && minutes < minutesOf(yesterday.close!)) {
    return `Open now · until ${clock(yesterday.close!)}`;
  }
  if (!today) return missingDay(hours) === 'Closed' ? 'Closed today' : 'Today’s hours aren’t listed';
  if (isClosedDay(today)) return 'Closed today';
  const open = minutesOf(today.open!), close = minutesOf(today.close!);
  if (minutes >= open && (close <= open || minutes < close)) return `Open now · until ${clock(today.close!)}`;
  return minutes < open ? `Closed now · opens ${clock(today.open!)}` : 'Closed now';
}

/** The station page's hours: today's status, the week, and where they came from. */
function hoursFact(station: Station) {
  const details = state.details?.id === station.id ? state.details : null;
  if (!details) return `<li>${icon('clock')}<span class="muted">Loading opening hours…</span></li>`;
  if (!details.hours.length) {
    return `<li>${icon('clock')}<span>Opening hours aren’t listed yet. Know them? Add them with a review.</span></li>`;
  }
  const byDay = new Map(details.hours.map(h => [h.day, h]));
  const sent = details.hours.filter(h => h.sentBy).sort((a, b) => (b.sentAt ?? '').localeCompare(a.sentAt ?? ''))[0];
  const source = !sent ? 'Hours from OpenStreetMap.'
    : `Hours updated by ${safe(sent.sentBy!)} on ${new Date(sent.sentAt!).toLocaleDateString('en-US', {month:'short', day:'numeric'})}${details.hours.some(h => !h.sentBy) ? ', the rest from OpenStreetMap' : ''}.`;
  return `<li>${icon('clock')}<div class="hours"><strong>${openStatus(details.hours)}</strong>
    <dl class="week">${WEEK.map(([day, name]) => `<div${day === bostonNow().day ? ' class="today"' : ''}><dt>${name}</dt><dd>${dayLine(byDay.get(day), missingDay(details.hours))}</dd></div>`).join('')}</dl>
    <small>${source}</small></div></li>`;
}

/** The open station's hours and reviews. */
async function loadDetails(id: number) {
  try {
    const response = await fetch(`/api/stations/${id}/details`);
    if (!response.ok) return;
    const body = await response.json() as { hours: DayHours[]; reviews: StationReview[] };
    state.details = {id, ...body};
    if (current()?.id === id && !dialog.open) render();
  } catch {
    // The station list already says when the server can't be reached.
  }
}

function reviewsFor(station: Station) {
  const details = state.details?.id === station.id ? state.details : null;
  const write = `<button data-action="write-review">${icon('star')}Write a review</button>`;
  if (!details) return `<p class="muted">Loading reviews…</p>`;
  const mine = details.reviews.find(review => review.username === state.user?.username);
  const list = details.reviews.map(review => `<div class="review">
      <div class="review-head">${stars(review.rating)}<span class="muted">${safe(review.username)} · ${new Date(review.createdAt).toLocaleDateString('en-US', {month:'short', day:'numeric', year:'numeric'})}</span></div>
      ${review.comment ? `<p>${safe(review.comment)}</p>` : ''}
      ${review.hoursDays ? `<small class="muted">${icon('clock', {size:12})}Sent opening hours for ${review.hoursDays === 7 ? 'the week' : `${review.hoursDays} ${review.hoursDays === 1 ? 'day' : 'days'}`}</small>` : ''}
    </div>`).join('');
  return `${list || '<p class="muted">No reviews yet.</p>'}<div class="actions">${mine ? write.replace('Write a review', 'Edit your review') : write}</div>`;
}

/** One day in the review form: what it is, and its times when it's open. '' is not known. */
type DayChoice = { kind:'' | 'open' | '24h' | 'closed'; open:string; close:string };
type HoursMode = 'unknown' | 'always' | 'same' | 'byday';
/** The hours listed when the form opened, so only the days they change are sent. */
let hoursStart = new Map<number, DayChoice>();

/** The listed hours as one choice per day (a day with no row reads as closed only under OpenStreetMap's rule). */
function dayChoices(hours: DayTimes[]): Map<number, DayChoice> {
  const byDay = new Map(hours.map(h => [h.day, h]));
  const missing: DayChoice['kind'] = hours.length && missingDay(hours as DayHours[]) === 'Closed' ? 'closed' : '';
  return new Map(WEEK.map(([day]) => {
    const h = byDay.get(day);
    const choice: DayChoice = !h ? {kind:missing, open:'', close:''}
      : isClosedDay(h) ? {kind:'closed', open:'', close:''}
      : h.is24h ? {kind:'24h', open:'', close:''} : {kind:'open', open:h.open!, close:h.close!};
    return [day, choice];
  }));
}

/** Which of the four shapes the hours have: nothing known, all day every day, the same daily, or by day. */
function hoursMode(choices: Map<number, DayChoice>): HoursMode {
  const days = [...choices.values()];
  if (days.every(d => d.kind === '')) return 'unknown';
  if (days.every(d => d.kind === '24h')) return 'always';
  if (days.every(d => d.kind === 'open' && d.open === days[0].open && d.close === days[0].close)) return 'same';
  return 'byday';
}

const MODES: [HoursMode, string][] = [['unknown', 'Not sure'], ['always', '24/7'], ['same', 'Same daily'], ['byday', 'By day']];

/**
 * Opening hours in the review and suggestion forms, folded away until wanted: first the shape (not
 * sure, 24/7, the same every day, or by day), then just the times that shape needs, filled with the
 * hours listed now.
 */
function hoursEditor(hours: DayTimes[]) {
  hoursStart = dayChoices(hours);
  const mode = hoursMode(hoursStart);
  const firstOpen = [...hoursStart.values()].find(d => d.kind === 'open');
  const option = (value: string, label: string, kind: string) => `<option value="${value}"${value === kind ? ' selected' : ''}>${label}</option>`;
  const rows = WEEK.map(([day, name]) => {
    const d = hoursStart.get(day)!;
    return `<div class="hours-row${d.kind === 'open' ? ' open' : ''}">
      <span class="day" aria-hidden="true">${name.slice(0, 3)}</span>
      <select name="kind-${day}" aria-label="${name}">${option('', 'Not sure', d.kind)}${option('open', 'Open', d.kind)}${option('24h', 'Open 24 hours', d.kind)}${option('closed', 'Closed', d.kind)}</select>
      <input type="time" name="open-${day}" value="${d.open}" aria-label="${name} opens"${d.kind === 'open' ? '' : ' hidden'}>
      <input type="time" name="close-${day}" value="${d.close}" aria-label="${name} closes"${d.kind === 'open' ? '' : ' hidden'}>
    </div>`;
  }).join('');
  return `<details class="hours-editor">
    <summary>${icon('clock')}<span>${hours.length ? 'Fix the opening hours' : 'Add opening hours'}</span><span class="muted">Optional</span></summary>
    <div class="hours-body">
      <div class="segmented" role="group" aria-label="Opening hours">${MODES.map(([value, label]) =>
        `<button type="button" data-hours-mode="${value}" aria-pressed="${value === mode}">${label}</button>`).join('')}</div>
      <input type="hidden" name="hours-mode" value="${mode}">
      <div class="times-pair" data-pane="same"${mode === 'same' ? '' : ' hidden'}>
        <label>Opens<input type="time" name="same-open" value="${firstOpen?.open ?? ''}"></label>
        <label>Closes<input type="time" name="same-close" value="${firstOpen?.close ?? ''}"></label>
      </div>
      <div class="hours-days" data-pane="byday"${mode === 'byday' ? '' : ' hidden'}>${rows}</div>
      <p class="hours-hint muted" data-pane="unknown"${mode === 'unknown' ? '' : ' hidden'}>No hours will be sent.</p>
      <p class="hours-hint muted" data-pane="always"${mode === 'always' ? '' : ' hidden'}>Open all day, every day.</p>
    </div>
  </details>`;
}

/** Switches the hours editor's shape: the pressed button, the hidden value, and which times show. */
function setHoursMode(mode: string) {
  dialog.querySelectorAll<HTMLButtonElement>('[data-hours-mode]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.hoursMode === mode)));
  dialog.querySelector<HTMLInputElement>('[name="hours-mode"]')!.value = mode;
  dialog.querySelectorAll<HTMLElement>('.hours-body [data-pane]').forEach(pane => { pane.hidden = pane.dataset.pane !== mode; });
}

/** A day of hours as the API takes it. */
type SentDay = { day:number; kind:'open'; open:string; close:string } | { day:number; kind:'24h' | 'closed' };

/** The hours editor's days that differ from what was listed when it opened, ready to send; or what's missing. */
function hoursFromForm(data: FormData): SentDay[] | string {
  const text = (key: string) => String(data.get(key) ?? '');
  const mode = text('hours-mode') as HoursMode;
  const wanted = new Map<number, DayChoice>();
  for (const [day, name] of WEEK) {
    if (mode === 'always') wanted.set(day, {kind:'24h', open:'', close:''});
    else if (mode === 'same') {
      if (!text('same-open') || !text('same-close')) return 'Fill in when it opens and closes.';
      wanted.set(day, {kind:'open', open:text('same-open'), close:text('same-close')});
    } else if (mode === 'byday') {
      const kind = text(`kind-${day}`) as DayChoice['kind'];
      if (kind === 'open' && (!text(`open-${day}`) || !text(`close-${day}`))) return `Fill in when it opens and closes on ${name}.`;
      wanted.set(day, {kind, open:kind === 'open' ? text(`open-${day}`) : '', close:kind === 'open' ? text(`close-${day}`) : ''});
    }
  }
  // Only days they set, and only the ones that differ from what was listed.
  return [...wanted].filter(([day, d]) => {
    const was = hoursStart.get(day);
    return d.kind !== '' && !(was && was.kind === d.kind && was.open === d.open && was.close === d.close);
  }).map(([day, d]): SentDay => d.kind === 'open' ? {day, kind:'open', open:d.open, close:d.close} : {day, kind:d.kind as '24h' | 'closed'});
}

/** Sends the review, with the days whose hours they changed. */
async function sendReview(form: HTMLFormElement) {
  const station = current();
  const error = form.querySelector<HTMLElement>('#form-error')!;
  const show = (message: string) => { error.textContent = message; error.hidden = false; };
  if (!station) return;
  if (!state.rating) {
    dialog.querySelector<HTMLElement>('[data-rating]')?.focus();
    return show('Choose a star rating.');
  }
  const data = new FormData(form);
  const hours = hoursFromForm(data);
  if (typeof hours === 'string') return show(hours);
  const done = setBusy(form.querySelector<HTMLButtonElement>('button[type=submit]'), 'Sending…');
  try {
    const response = await fetch(`/api/stations/${station.id}/reviews`, {
      method:'POST', headers:{'content-type':'application/json'},
      body:JSON.stringify({rating:state.rating, comment:String(data.get('comment') ?? '').trim() || undefined, hours:hours.length ? hours : undefined}),
    });
    const result = await response.json().catch(() => ({})) as ApiError;
    if (response.status === 401) state.user = null;
    if (!response.ok) return show(response.status === 401 ? 'Your session ended. Log in again to send it.' : problem(result, response.status));
    dialog.close();
    myReviewsFor = 0; // the Account page's list asks again
    await loadDetails(station.id);
    render();
    notify(hours.length ? 'Thanks! Your review and the opening hours are up.' : 'Thanks! Your review is up.');
  } catch {
    show('Couldn’t reach the server. Is it running?');
  } finally {
    done();
  }
}

function placeDetail(place: Place) {
  const suggest = place.suggested ? ''
    : state.user ? `<button class="primary" data-modal="suggest-place">${icon('plus')}Suggest as refill station</button>`
    : `<button class="primary" data-action="login-to-suggest">${icon('plus')}Log in to suggest</button>`;
  return `<button class="back" data-action="back-map">${icon('back')}All stations</button>
    <div class="detail-head"><h1>${safe(place.name)}</h1></div>
    <p class="detail-meta">${place.address ? safe(place.address) : 'No address listed'}</p>
    <div class="actions">${suggest}<button data-action="directions">${icon('directions')}Directions</button></div>
    ${routePanel(place)}
    <ul class="facts"><li>${icon(place.suggested ? 'clock' : 'drop')}<span>${place.suggested
      ? 'Suggested as a refill station. A moderator will review it.'
      : 'Not a known refill station. If it has a fountain or bottle filler, suggest it so others can find it.'}</span></li></ul>`;
}

/** "500 m · 6 min walk": a radius and how long walking it takes (about 80 m a minute). */
const radiusLabel = (radius: number) => `${meters(radius)} · ${Math.max(1, Math.round(radius / 80))} min walk`;
/** How far along the slider's track the thumb is, for the filled part of the track. */
const radiusFill = (radius: number) => `${((radius - RADIUS.min) / (RADIUS.max - RADIUS.min)) * 100}%`;

/** The list's heading during a search: where, how many, and a slider for the radius. */
function nearHead(items: Station[]) {
  const near = state.near!;
  const count = !near.found || near.loading ? 'Finding stations…'
    : `${items.length} ${items.length === 1 ? 'station' : 'stations'} within ${meters(near.radius)}, nearest first`;
  return `<div class="section-head"><div class="spread"><h2>Near ${safe(near.label)}</h2><button class="link" data-action="clear-near">Clear search</button></div>
      <p class="muted" role="status">${count}</p></div>
    <div class="radius">
      <label for="radius">Within <strong data-radius-label>${radiusLabel(near.radius)}</strong></label>
      <input id="radius" type="range" min="${RADIUS.min}" max="${RADIUS.max}" step="${RADIUS.step}" value="${near.radius}"
        aria-valuetext="${meters(near.radius)}" style="--fill:${radiusFill(near.radius)}">
      <div class="radius-scale" aria-hidden="true"><span>${meters(RADIUS.min)}</span><span>${meters(RADIUS.max)}</span></div>
    </div>`;
}

/** Dragging the slider: the label and the map's circle follow; the list waits for the release (onRadiusChange). */
function onRadiusInput(slider: HTMLInputElement) {
  const near = state.near;
  if (!near) return;
  const radius = Number(slider.value);
  near.radius = radius; // so a redraw mid-drag keeps the thumb where it is
  slider.style.setProperty('--fill', radiusFill(radius));
  slider.setAttribute('aria-valuetext', meters(radius));
  const label = main.querySelector('[data-radius-label]');
  if (label) label.textContent = radiusLabel(radius);
  showSearchArea({lat:near.lat, lng:near.lng, radius}, PIN);
}

/** The search bar over the map. Its suggestions are filled in by updateSearchList. */
function searchBar() {
  return `<div class="map-search" role="search">
    <span class="search-icon">${icon('search')}</span>
    <input id="search" type="search" role="combobox" aria-label="Search a place or address" aria-autocomplete="list"
      aria-controls="search-results" aria-expanded="false" autocomplete="off" spellcheck="false"
      placeholder="Search a place or address" value="${safe(searchText)}">
    <button type="button" class="icon-button search-clear" data-action="clear-search-text" aria-label="Clear search" title="Clear search">${icon('close', {size:16})}</button>
    <ul id="search-results" class="search-results" role="listbox" aria-label="Places" hidden></ul>
  </div>`;
}

/** What the suggestions offer: "Near your location" before anything is typed, then what the search found. */
function searchChoices(): (SearchHit | 'me')[] {
  const text = searchText.trim();
  if (!text) return ['me'];
  const places = searchFor === text ? searchHits : [];
  const addresses = addressFor === text ? addressHits : [];
  // "15 Beacon St" is after an address: those first, then the places at it.
  return /^\d/.test(text) ? [...addresses, ...places] : [...places, ...addresses];
}

/** Redraws the suggestions in place (typing doesn't re-render the page). */
function updateSearchList() {
  const input = main.querySelector<HTMLInputElement>('#search');
  const list = main.querySelector<HTMLUListElement>('#search-results');
  if (!input || !list) return;
  const text = searchText.trim();
  const choices = searchChoices();
  const lookingUp = addressPendingFor === text;
  const status = text.length < 2 ? '' : searchFor !== text ? 'Searching…'
    : lookingUp ? 'Looking up addresses…'
    : choices.length ? ''
    : searchFailed || (addressFailed && addressFor === text) ? 'Search isn’t working right now. Try again in a moment.'
    : addressesOff ? 'No places found. Try another name.' : 'No places or addresses found. Try a house number and street.';
  // With both places and addresses listed, each group gets a heading.
  const group = (choice: SearchHit | 'me') => choice !== 'me' && choice.isAddress ? 'Addresses' : 'Places';
  const mixed = new Set(choices.map(group)).size > 1;
  list.innerHTML = choices.map((choice, i) => {
    const body = choice === 'me'
      ? `${icon('locate')}<span><strong>Near your location</strong><small>Stations around where you are</small></span>`
      : choice.isAddress
      ? `${icon('pin')}<span><strong>${safe(choice.name)}</strong><small>${safe(choice.address ?? 'Address')}</small></span>`
      : `${icon(choice.isStation ? 'drop' : 'map')}<span><strong>${safe(choice.name)}</strong><small>${safe(
          [choice.isStation ? 'Refill station' : '', choice.address ?? (choice.isStation ? '' : 'Place')].filter(Boolean).join(' · '))}</small></span>`;
    const heading = mixed && (i === 0 || group(choices[i - 1]) !== group(choice)) ? `<li class="search-heading" role="presentation">${group(choice)}</li>` : '';
    return `${heading}<li id="search-option-${i}" role="option" data-choice="${i}" aria-selected="${i === searchActive}">${body}</li>`;
  }).join('') + (status ? `<li class="search-status" role="status">${status}</li>` : '');
  const show = searchOpen && (choices.length > 0 || status !== '');
  list.hidden = !show;
  input.setAttribute('aria-expanded', String(show));
  if (searchActive >= 0 && show) input.setAttribute('aria-activedescendant', `search-option-${searchActive}`);
  else input.removeAttribute('aria-activedescendant');
}

/** Asks the server as they type, a moment after they pause. */
function onSearchInput(value: string) {
  searchText = value;
  searchActive = -1;
  searchOpen = true;
  window.clearTimeout(searchTimer);
  const text = value.trim();
  if (addressPendingFor && addressPendingFor !== text) {
    addressRequest?.abort();
    addressPendingFor = null;
  }
  if (text.length >= 2 && text !== searchFor) searchTimer = window.setTimeout(() => void runSearch(text), 250);
  updateSearchList();
}

async function runSearch(text: string) {
  searchRequest?.abort();
  searchRequest = new AbortController();
  const center = mapCenter(); // of equally good matches, the nearest come first
  try {
    const response = await fetch(`/api/search?q=${encodeURIComponent(text)}&lat=${center.lat.toFixed(5)}&lng=${center.lng.toFixed(5)}`, {signal:searchRequest.signal});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    searchHits = (await response.json() as { results: SearchHit[] }).results;
    searchFailed = false;
  } catch (error) {
    if ((error as Error).name === 'AbortError') return; // a newer search took over
    searchHits = [];
    searchFailed = true;
  }
  searchFor = text;
  updateSearchList();
  // Our own places don't have every address: look it up when it has a house number or few places matched.
  if (!addressesOff && text.length >= 3 && (/\d/.test(text) || searchHits.length < 3)) void lookUpAddresses(text);
}

async function lookUpAddresses(text: string) {
  addressRequest?.abort();
  addressRequest = new AbortController();
  addressPendingFor = text;
  updateSearchList();
  const center = mapCenter();
  try {
    const response = await fetch(`/api/geocode?q=${encodeURIComponent(text)}&lat=${center.lat.toFixed(4)}&lng=${center.lng.toFixed(4)}`, {signal:addressRequest.signal});
    const body = await response.json().catch(() => ({})) as ApiError & { reason?: string; results?: {name:string; area:string | null; lat:number; lng:number}[] };
    if (response.status === 503 && body.reason === 'not_configured') addressesOff = true;
    addressFailed = !response.ok && !addressesOff;
    // Skip an address that repeats a place already listed (same name within about 150 m).
    const repeats = (hit: {name:string; lat:number; lng:number}) => searchHits.some(place =>
      place.name.toLowerCase() === hit.name.toLowerCase() && milesBetween(place, hit) < 0.1);
    addressHits = (body.results ?? []).filter(hit => !repeats(hit))
      .map((hit, i) => ({id:-1 - i, name:hit.name, address:hit.area, lat:hit.lat, lng:hit.lng, isStation:false, isAddress:true}));
  } catch (error) {
    if ((error as Error).name === 'AbortError') return; // a newer search took over
    addressHits = [];
    addressFailed = true;
  }
  addressFor = text;
  addressPendingFor = null;
  updateSearchList();
}

/** A suggestion was picked: show the stations around it. */
async function chooseSearch(index: number) {
  const choice = searchChoices()[index];
  if (!choice) return;
  searchOpen = false;
  searchActive = -1;
  main.querySelector<HTMLInputElement>('#search')?.blur(); // puts a phone's keyboard away
  if (choice === 'me') {
    const where = await startLocation();
    if (typeof where === 'string') return notify(LOCATION_PROBLEMS[where]);
    if (!inBoston(where)) return notify('You’re outside Boston, so there are no stations around you to show.');
    searchText = 'Your location';
    return searchNear({label:'your location', lat:where.lat, lng:where.lng});
  }
  searchText = choice.name;
  // A refill station opens like a tap on its pin; places and addresses show the stations around them.
  if (choice.isStation && stations.some(station => station.id === choice.id)) {
    state.near = null;
    selectStation(choice.id);
    render();
    main.querySelector<HTMLElement>('.back')?.focus();
    return;
  }
  searchNear({label:choice.name, lat:choice.lat, lng:choice.lng});
}

/**
 * How far the floating buttons reach in from each edge of the map, so a fitted circle stays clear
 * of them: on a phone the search bar and filter row on top, the bottom buttons above the sheet.
 */
function edgePadding() {
  const box = (selector: string) => main.querySelector(selector)?.getBoundingClientRect();
  const map = box('.map');
  if (!map) return undefined;
  const gap = 16;
  const inset = sheetInset(); // the map's own padding already keeps clear of the sheet
  const top = Math.max(map.top, box('.map-search')?.bottom ?? 0, box('.map-tools')?.bottom ?? 0);
  const bottom = Math.min(map.bottom - inset, box('.maplibregl-ctrl-bottom-left')?.top ?? Infinity);
  const controls = box('.map-controls');
  return {
    top: top - map.top + gap,
    bottom: map.bottom - inset - bottom + gap,
    left: gap,
    right: controls ? map.right - controls.left + gap : gap,
  };
}

/** Lists the stations within the radius of a place (GET /api/stations/near) and circles them on the map. */
async function searchNear(center: {label:string; lat:number; lng:number}, radius = state.near?.radius ?? 500) {
  // A new radius around the same spot keeps the old list up until the new one arrives (no flash).
  const previous = state.near;
  const sameSpot = previous?.lat === center.lat && previous?.lng === center.lng;
  const near: NearSearch = {label:center.label, lat:center.lat, lng:center.lng, radius, found:sameSpot ? previous!.found : null, loading:true};
  Object.assign(state, {view:'map', selected:0, place:null, route:null, near});
  placing = false;
  if (!sameSpot) sheetCollapsed = false;
  render();
  fitSearchArea(edgePadding());
  try {
    const response = await fetch(`/api/stations/near?lat=${center.lat.toFixed(6)}&lng=${center.lng.toFixed(6)}&radius=${radius}`);
    const body = await response.json().catch(() => ({})) as ApiError & { stations?: { id:number; meters:number }[] };
    if (state.near !== near) return; // a newer search took over
    if (!response.ok || !body.stations) {
      state.near = null;
      render();
      return notify(problem(body, response.status));
    }
    near.found = new Map(body.stations.map(station => [station.id, station.meters]));
    near.loading = false;
    render();
  } catch {
    if (state.near !== near) return;
    state.near = null;
    render();
    notify('Couldn’t reach the server. Is it running?');
  }
}

/** The sheet's handle: a grab bar, plus a one-line summary while it's pulled down. */
function sheetHandle(items: Station[]) {
  const target = current() ?? state.place;
  const route = target && state.route?.to === target.id ? state.route : null;
  const summary = target ? [target.name, route ? walkTime(route.duration) : ''].filter(Boolean).join(' · ')
    : loading ? 'Loading stations…'
    : state.near ? `${state.near.found ? items.length : '…'} near ${state.near.label}`
    : `${items.length} refill ${items.length === 1 ? 'station' : 'stations'} nearby`;
  return `<span class="grabber" aria-hidden="true"></span><span class="sheet-summary">${safe(summary)}</span>
    <span class="sr-only">${sheetCollapsed ? 'Show' : 'Hide'} ${target ? 'details' : 'the station list'}</span>`;
}

/** How many pixels of the map the sheet covers, so the map centers things above it. */
function sheetInset() {
  const sheet = main.querySelector<HTMLElement>('.map-layout .sidebar');
  if (!phone.matches || !sheet) return 0;
  return sheetCollapsed ? sheet.querySelector<HTMLElement>('.sheet-handle')!.offsetHeight : sheet.offsetHeight;
}

/** Pulls the sheet down to its handle or back up, in place so it slides (render() would redraw it). */
function setSheet(collapsed: boolean) {
  sheetCollapsed = collapsed;
  const layout = main.querySelector<HTMLElement>('.map-layout');
  const handle = layout?.querySelector<HTMLElement>('.sheet-handle');
  if (!layout || !handle) return;
  layout.classList.toggle('sheet-collapsed', collapsed);
  handle.setAttribute('aria-expanded', String(!collapsed));
  handle.innerHTML = sheetHandle(visibleStations());
  setBottomInset(sheetInset());
}

function mapView() {
  const selected = current();
  const items = visibleStations();
  const heading = 'Nearby refill stations';
  const saved = selected ? state.saved.has(selected.id) : false;
  return `<div class="map-layout ${sheetCollapsed ? 'sheet-collapsed' : ''}"><section class="sidebar ${selected || state.place ?'detail':''}">
    <button class="sheet-handle" data-action="sheet" aria-expanded="${!sheetCollapsed}">${sheetHandle(items)}</button>
    ${state.place && !selected ? placeDetail(state.place) : selected ? `
      <button class="back" data-action="back-map">${icon('back')}All stations</button>
      <div class="detail-head"><h1>${safe(selected.name)}</h1>
        <button class="icon-button" data-action="favorite" aria-label="${saved ? 'Saved. Remove from saved stations' : 'Save station'}" title="${saved ? 'Saved' : 'Save station'}" aria-pressed="${saved}">${icon('heart', {filled:saved})}</button></div>
      <div class="detail-meta"><span>${[describe(selected), distance(selected)].filter(Boolean).join(' · ')}</span>${chip(selected.status)}</div>
      <div class="actions"><button class="primary" data-action="directions">${icon('directions')}Directions</button><button data-modal="report">${icon('flag')}Report status</button></div>
      ${routePanel(selected)}
      <ul class="facts">
        ${hoursFact(selected)}
        ${selected.seasonal ? `<li>${icon('alert')}<span>Seasonal: usually shut off in winter.</span></li>` : ''}
        <li>${icon('user')}<span>${selected.accessible ? 'Wheelchair accessible' : 'Wheelchair access not confirmed'}</span></li>
      </ul>
      <section class="reviews"><h2>Reviews</h2>${reviewsFor(selected)}</section>
    ` : `
      <header class="sidebar-header"><div class="wordmark">${icon('drop', {size:24})}<strong>RefillMap</strong></div>
        <p class="muted">Drinking fountains and bottle fillers across Boston</p></header>
      ${state.near ? nearHead(items) : `<div class="section-head"><h2>${heading}</h2>
        <p class="muted">${loading ? 'Loading stations…' : `${items.length} stations, nearest to ${origin.label} first`}</p></div>
      <p class="hint">${state.hidePlaces ? 'Other places are hidden. Turn the gray dots back on in Additional filters.'
        : 'Zoom in to see other places as gray dots. Know one with a refill station? Select it to suggest it.'}</p>`}
      <div class="list">${loading || (state.near && !state.near.found) ? skeletonCards() : items.map(stationCard).join('')
        || `<p class="empty">${state.near ? `No refill stations within ${meters(state.near.radius)}. Try a wider radius.` : 'No stations match these filters.'}</p>`}</div>
    `}
    <small class="credit">Station data © OpenStreetMap contributors</small>
  </section>${mapPanel(items)}</div>`;
}

/** Loads the stats each time the page opens; the last numbers stay up (dimmed) until the new ones arrive. */
async function loadStats() {
  statsLoading = true;
  if (state.view === 'stats') render();
  try {
    const response = await fetch('/api/stats');
    const body = await response.json().catch(() => ({})) as ApiError & Partial<Stats>;
    if (!response.ok || !body.neighborhoods) throw new Error(problem(body, response.status));
    state.stats = body as Stats;
    statsProblem = '';
  } catch (error) {
    statsProblem = error instanceof TypeError ? 'Couldn’t reach the server. Is it running?' : (error as Error).message;
  }
  statsLoading = false;
  if (state.view === 'stats') render();
}

const count = (n: number) => n.toLocaleString('en-US');
const plural = (n: number, word: string) => `${count(n)} ${word}${n === 1 ? '' : 's'}`;
const oneDecimal = (n: number) => n.toLocaleString('en-US', {minimumFractionDigits:1, maximumFractionDigits:1});

/** A row in a card's list: a name with a note under it, and a number with its unit. */
const listRow = (name: string, note: string, value: string, unit: string) =>
  `<li><span class="list-name">${safe(name)}<small>${safe(note)}</small></span><span class="list-value"><strong>${value}</strong><small>${unit}</small></span></li>`;

/** A stat tile: what it counts, the number, and a line of context. */
const tile = (label: string, value: string, note: string) =>
  `<div class="metric"><span class="metric-label">${label}</span><strong>${value}</strong><span class="metric-note">${note}</span></div>`;

/** Neighborhoods ranked by stations per 10,000 residents, as bars (hover or focus for the counts) or a table. */
function neighborhoodChart(data: Stats) {
  const ranked = data.neighborhoods.filter(n => n.perTenThousand !== null);
  const unranked = data.neighborhoods.filter(n => n.perTenThousand === null);
  const top = Math.max(...ranked.map(n => n.perTenThousand!), 0.01);
  const describeRow = (n: NeighborhoodStats) => `${n.name}: ${oneDecimal(n.perTenThousand!)} per 10,000 residents (${plural(n.stations, 'station')}, ${count(n.population!)} residents)`;
  const bars = `<div class="chart"><ol class="ranked" aria-label="Refill stations per 10,000 residents, by neighborhood">${ranked.map(n => `
      <li class="ranked-row" tabindex="0" aria-label="${safe(describeRow(n))}" data-name="${safe(n.name)}" data-rate="${oneDecimal(n.perTenThousand!)}"
        data-stations="${n.stations}" data-population="${n.population}" data-per="${n.residentsPerStation ?? ''}">
        <span class="ranked-name">${safe(n.name)}</span>
        <span class="ranked-track" aria-hidden="true"><i style="width:${(n.perTenThousand! / top) * 100}%"></i></span>
        <span class="ranked-value" aria-hidden="true">${oneDecimal(n.perTenThousand!)}</span>
      </li>`).join('')}</ol><div class="chart-tip" role="tooltip" hidden></div></div>`;
  const cell = (n: number | null, format = count) => n === null ? '<span class="muted">–</span>' : format(n);
  const table = `<div class="table-wrap"><table class="data"><caption class="sr-only">Refill stations by neighborhood</caption>
    <thead><tr><th scope="col">Neighborhood</th><th scope="col" class="num">Stations</th><th scope="col" class="num">Residents</th>
      <th scope="col" class="num">Per 10,000</th><th scope="col" class="num">Residents per station</th></tr></thead>
    <tbody>${[...ranked, ...unranked].map(n => `<tr><th scope="row">${safe(n.name)}</th><td class="num">${n.stations}</td><td class="num">${cell(n.population)}</td>
      <td class="num">${cell(n.perTenThousand, oneDecimal)}</td><td class="num">${cell(n.residentsPerStation)}</td></tr>`).join('')}</tbody></table></div>`;
  const folded = unranked.map(n => n.stations ? `${n.name} (${plural(n.stations, 'station')})` : n.name);
  return `<div class="panel">
    <div class="panel-head"><div><h2>Stations per 10,000 residents</h2>
      <p class="muted">${data.perTenThousand === null ? '' : `Boston overall: ${oneDecimal(data.perTenThousand)}. `}Neighborhoods from most to fewest.</p></div>
      <div class="segmented" role="group" aria-label="Show the neighborhoods as">
        <button data-stats-view="chart" aria-pressed="${!statsTable}">Chart</button><button data-stats-view="table" aria-pressed="${statsTable}">Table</button></div></div>
    ${statsTable ? table : bars}
    ${folded.length && !statsTable ? `<p class="fine">Not ranked: ${safe(folded.join(', '))}. The City counts their residents with neighboring areas.</p>` : ''}
  </div>`;
}

function statsView() {
  const data = state.stats;
  const head = (note: string) => `<div class="page-head"><h1>Refill access, neighborhood by neighborhood</h1><p class="muted">${note}</p></div>`;
  if (!data) {
    return `<section class="page">${head(statsProblem ? safe(statsProblem) : 'Loading the numbers…')}
      ${statsProblem ? '<div class="actions"><button data-action="retry-stats">Try again</button></div>'
        : `<div class="metrics">${'<div class="metric skeleton" aria-hidden="true"><span class="bone meta"></span><span class="bone title"></span></div>'.repeat(4)}</div>`}</section>`;
  }
  const {stations, population} = data;
  const ranked = data.neighborhoods.filter(n => n.perTenThousand !== null);
  const without = ranked.filter(n => n.stations === 0);
  const withoutResidents = without.reduce((sum, n) => sum + (n.population ?? 0), 0);
  // Most residents per station: the ones with none first (biggest first), then the fewest per resident.
  const scarce = [...ranked].sort((a, b) => (a.stations === 0) !== (b.stations === 0) ? (a.stations === 0 ? -1 : 1)
    : a.stations === 0 ? b.population! - a.population! : b.residentsPerStation! - a.residentsPerStation!).slice(0, 5);
  const share = (n: number) => stations.total ? Math.round((n / stations.total) * 100) : 0;
  const meter = (label: string, n: number) => `<div class="meter-row" role="img" aria-label="${label}: ${n} of ${stations.total} stations (${share(n)}%)">
      <span>${label}</span><strong>${count(n)}</strong><span class="meter" aria-hidden="true"><i style="width:${share(n)}%"></i></span></div>`;
  return `<section class="page ${statsLoading ? 'refreshing' : ''}">
    ${head(`${plural(stations.total, 'refill station')} from OpenStreetMap, against the City of Boston’s ${population.year ?? ''} population figures.`)}
    ${statsProblem ? `<p class="note" role="alert">${safe(statsProblem)} Showing the last numbers that loaded.</p>` : ''}
    <div class="metrics">
      ${tile('Refill stations', count(stations.total), 'Drinking fountains and bottle fillers')}
      ${tile('Per 10,000 residents', data.perTenThousand === null ? '–' : oneDecimal(data.perTenThousand), `Boston overall, ${count(population.total)} residents`)}
      ${tile('Neighborhoods with none', count(without.length), without.length ? `${count(withoutResidents)} residents` : 'Every neighborhood has one')}
      ${tile('Have a bottle filler', `${share(stations.bottleFillers)}%`, `${count(stations.bottleFillers)} of ${count(stations.total)} stations`)}
    </div>
    ${neighborhoodChart(data)}
    <div class="cards">
      <div class="panel">
        <div class="card-head"><h2>What the stations have</h2><p class="muted">Out of ${plural(stations.total, 'station')}.</p></div>
        <div class="meters">${meter('Fountain', stations.fountains)}${meter('Bottle filler', stations.bottleFillers)}${meter('Fountain and bottle filler', stations.both)}${meter('Seasonal (off in winter)', stations.seasonal)}</div>
      </div>
      <div class="panel">
        <div class="card-head"><h2>Most residents per station</h2><p class="muted">Where a refill is hardest to find.</p></div>
        <ol class="ranked-list">${scarce.map(n => listRow(n.name, n.stations === 0 ? 'No refill stations' : plural(n.stations, 'station'),
          count(n.stations === 0 ? n.population! : n.residentsPerStation!), n.stations === 0 ? 'residents' : 'per station')).join('')}</ol>
      </div>
      <div class="panel">
        <div class="card-head"><h2>Broken reports</h2><p class="muted">Most in the last 30 days.</p></div>
        ${data.brokenReports.length
          ? `<ol class="ranked-list">${data.brokenReports.map(r => listRow(r.name, `Last ${new Date(r.lastReported).toLocaleDateString('en-US', {month:'short', day:'numeric'})}`,
              count(r.reports), r.reports === 1 ? 'report' : 'reports')).join('')}</ol>`
          : `<div class="empty-state"><span class="empty-icon" aria-hidden="true">${icon('check')}</span>
              <div><strong>None in the last 30 days</strong><p class="muted">Reports sent from a station’s page aren’t saved to the database yet.</p></div></div>`}
      </div>
    </div>
    <p class="fine">Stations are counted in the neighborhood whose boundary they’re in. Station data © OpenStreetMap contributors; neighborhoods and population from Analyze Boston.</p>
  </section>`;
}

/** The hover and focus readout on the neighborhood chart: the rate first, then the counts behind it. */
function showChartTip(row: HTMLElement) {
  const chart = row.closest<HTMLElement>('.chart');
  const tip = chart?.querySelector<HTMLElement>('.chart-tip');
  if (!chart || !tip) return;
  const {name = '', rate = '', stations: n = '0', population: people = '0', per = ''} = row.dataset;
  const line = (tag: string, text: string) => { const element = document.createElement(tag); element.textContent = text; return element; };
  tip.replaceChildren(
    line('strong', `${rate} per 10,000 residents`),
    line('span', name),
    line('span', `${plural(Number(n), 'station')} · ${count(Number(people))} residents${per ? ` · 1 per ${count(Number(per))}` : ''}`),
  );
  tip.hidden = false;
  const box = chart.getBoundingClientRect();
  const end = row.querySelector('i')!.getBoundingClientRect();
  const top = row.getBoundingClientRect().top - box.top - tip.offsetHeight - 6;
  tip.style.left = `${Math.min(Math.max(end.right - box.left - tip.offsetWidth / 2, 0), box.width - tip.offsetWidth)}px`;
  tip.style.top = `${top < 0 ? row.getBoundingClientRect().bottom - box.top + 6 : top}px`;
}

/** A row in an Account list: an icon, a title with a line under it, and an arrow. `attrs` makes it a button. */
const accountRow = (attrs: string, lead: string, title: string, note: string) =>
  `<button class="list-row" ${attrs}>${lead}<span><strong>${title}</strong><small>${note}</small></span>${icon('chevron')}</button>`;

function accountView() {
  const user = state.user;
  const since = user ? new Date(user.createdAt).toLocaleDateString('en-US', {month:'long', year:'numeric'}) : '';
  const profile = user ? `<div class="profile">
      <span class="avatar" aria-hidden="true">${safe(user.username.slice(0, 1).toUpperCase())}</span>
      <div class="profile-text"><strong>${safe(user.username)}</strong>
        <span class="muted">${safe(user.email)} · Member since ${since}</span>
        ${isStaff() ? `<span class="role-line"><span class="chip role">${user.role === 'admin' ? 'Admin' : 'Moderator'}</span>${state.normalView
          ? 'Seeing the site as a regular user would; your permissions haven’t changed.' : 'You can see the moderation queue.'}</span>` : ''}</div>
      <div class="actions">${isStaff() ? `<button data-action="toggle-normal-view" aria-pressed="${state.normalView}">${state.normalView ? 'Show admin view' : 'Show normal view'}</button>` : ''}<button data-action="logout">Sign out</button></div>
    </div>` : `<div class="profile">
      <span class="avatar signed-out" aria-hidden="true">${icon('user', {size:24})}</span>
      <div class="profile-text"><strong>You’re not signed in</strong><span class="muted">Log in to write reviews, send opening hours and suggest refill stations.</span></div>
      <div class="actions"><button class="primary" data-modal="login">Log in</button><button data-modal="signup">Create account</button></div>
    </div>`;

  const saved = state.saved.size;
  const reviews = state.myReviews;
  const reviewRows = !user ? '' : reviews === null ? '<p class="list-empty">Loading your reviews…</p>'
    : reviews.length ? reviews.map(review => accountRow(`data-station="${review.stationId}"`, icon('drop'), safe(review.stationName ?? 'A station'),
        `${stars(review.rating)}${new Date(review.createdAt).toLocaleDateString('en-US', {month:'short', day:'numeric'})}${review.hoursDays ? ' · sent opening hours' : ''}${review.comment ? ` · “${safe(review.comment)}”` : ''}`)).join('')
    : '<p class="list-empty">No reviews yet. Open a station on the map to write one.</p>';
  const waiting = state.queue?.length;

  return `<section class="page account">
    <div class="page-head"><h1>Account</h1></div>
    ${profile}
    <section class="account-section"><h2>Your stations</h2><div class="list-card">
      ${accountRow('data-view="saved"', icon('heart'), 'Saved stations', saved ? `${saved} saved` : 'Tap the heart on a station to save it')}
      ${user ? `<div class="list-group"><h3>Your reviews</h3>${reviewRows}</div>` : ''}
    </div></section>
    <section class="account-section"><h2>Help the map</h2><div class="list-card">
      ${accountRow('data-action="suggest-location"', icon('plus'), 'Suggest a location', 'Tap the map where a refill station is')}
      ${staffView() ? accountRow('data-action="open-queue"', icon('check'), 'Moderation queue',
        waiting === undefined ? 'Suggestions waiting for a decision' : waiting ? `${waiting} waiting` : 'Nothing waiting') : ''}
    </div></section>
  </section>`;
}

function savedView() {
  const items = stations.filter(station=>state.saved.has(station.id));
  return `<section class="page">
    <div class="page-head"><div class="spread"><h1>Saved stations</h1><button data-action="back-map">${icon('map')}Back to the map</button></div>
      <p class="muted">${items.length === 1 ? '1 saved station' : `${items.length} saved stations`}</p></div>
    <div class="columns saved"><div class="list">${items.map(station=>`<div class="panel">${stationCard(station)}<div class="actions"><button data-remove="${station.id}" aria-label="Remove ${safe(station.name)} from saved stations">${icon('heart', {filled:true})}Remove</button></div></div>`).join('') || `<p class="empty">${state.user ? 'No saved stations yet. Open a station and select the heart to save it.' : 'Log in to save stations: open one and select the heart.'}</p>`}</div>
    ${mapPanel(items)}</div></section>`;
}

function render() {
  if (state.view !== 'map') placing = false;
  if (state.view === 'account' && state.user && myReviewsFor !== state.user.id) {
    myReviewsFor = state.user.id;
    state.myReviews = null;
    void loadMyReviews();
  }
  if (state.view === 'account' && staffView() && state.queue === null && !queueLoading) void loadQueue();
  const typing = document.activeElement?.id === 'search' ? (document.activeElement as HTMLInputElement).selectionStart : null;
  const sliding = document.activeElement?.id === 'radius';
  const views = {map:mapView,stats:statsView,account:accountView,saved:savedView};
  main.innerHTML = views[state.view]();
  const search = main.querySelector<HTMLInputElement>('#search');
  if (search && typing !== null) {
    search.focus({preventScroll:true});
    search.setSelectionRange(typing, typing);
  }
  if (sliding) main.querySelector<HTMLElement>('#radius')?.focus({preventScroll:true});
  updateSearchList();
  main.querySelector('h1')?.setAttribute('tabindex', '-1');
  document.querySelectorAll('nav button').forEach(button=>{
    if (button.getAttribute('data-view') === (state.view==='saved'?'account':state.view)) button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current');
  });
  const target = current() ?? state.place;
  routing = Boolean(state.route && target?.id === state.route.to);
  if (!routing) stopCompass();
  syncHeading();
  const slot = main.querySelector('.map-canvas');
  if (!slot) return;
  setBottomInset(sheetInset());
  mountMap(slot);
  showPins(pinned.map(station => ({
    id:station.id, lat:station.lat, lng:station.lng,
    label:`${station.name}, ${station.status ?? 'no reports yet'}`,
    tone:station.status?.toLowerCase() ?? 'unreported',
    icon:station.status ? icon(statusIcons[station.status], {size:14}) : '',
  })), state.selected);
  showPlaces(visiblePlaces(), state.place?.id ?? 0);
  drawRoute();
  showSearchArea(state.near && state.view === 'map' ? state.near : null, PIN);
  setPicking(placing && state.view === 'map' ? pickSpot : null);
  showPickedSpot(placing && state.view === 'map' ? spot : null, PIN);
  syncMapControls();
  const selected = current();
  if (selected && selected.id !== detailsFor) {
    detailsFor = selected.id;
    void loadDetails(selected.id);
  }
  if (selected && selected.id !== focused) focusOn(selected.lat, selected.lng);
  focused = selected?.id ?? 0;
}

/** The suggestion forms' one required question: which type of refill station it is. */
const KIND_CHOICES: [Kind, string, string][] = [['Bottle filler', 'Bottle filler', 'Fills a bottle'], ['Fountain', 'Drinking fountain', 'Drink from the spout']];
const kindQuestion = () => `<fieldset class="plain"><legend>What type of refill station is it?</legend>
  <div class="kind-options">${KIND_CHOICES.map(([value, label, note]) =>
    `<label class="kind-option"><input type="radio" name="kind" value="${value}" required><span><strong>${label}</strong><small>${note}</small></span></label>`).join('')}</div></fieldset>`;

const options = (values: string[]) => values.map(value=>`<option>${safe(value)}</option>`).join('');
const input = (name: string, label: string, type = 'text', extra = '') =>
  `<label>${label}<input name="${name}" type="${type}" required ${extra}></label>`;

function modalContent(name: Modal): [string,string,string] {
  switch (name) {
    case 'filters':
      return ['Additional filters', `<label>Station type<select name="kind">${options(['Water',...kinds])}</select></label>
        <label>Maximum walk (minutes, 0 for any)<input name="minutes" type="number" min="0" max="120" value="${state.minutes}" required></label>
        <fieldset><legend>Availability</legend><label class="inline"><input type="checkbox" name="accessible" ${state.accessible?'checked':''}> Wheelchair accessible</label>
        <label class="inline"><input type="checkbox" name="working" ${state.working?'checked':''}> Working stations only</label></fieldset>
        <fieldset><legend>On the map</legend><label class="inline"><input type="checkbox" name="hide-places" ${state.hidePlaces?'checked':''}> Hide gray dots (places without a refill station)</label></fieldset>`, 'Apply filters'];
    case 'report':
      return ['Report station status', `<p class="muted">${safe(current()?.name ?? '')}</p>
        <fieldset class="plain"><legend>How is this station right now?</legend><div class="status-options">
        ${statuses.map(status=>`<button type="button" class="status-option" data-status="${status}" aria-pressed="${state.reportStatus===status}">${icon(statusIcons[status], {size:14})}${status}</button>`).join('')}</div></fieldset>
        <label>Status comment (optional)<textarea name="comment" rows="2" maxlength="500"></textarea></label>`, 'Submit report'];
    case 'review': {
      const station = current();
      const mine = state.details?.reviews.find(review => review.username === state.user?.username);
      return [mine ? 'Edit your review' : 'Write a review', `<p class="muted">${safe(station?.name ?? '')}</p>
        <fieldset class="plain"><legend>Your rating</legend><div class="actions stars" aria-label="Rating">
        ${[1,2,3,4,5].map(rating=>`<button type="button" class="icon-button${rating <= state.rating ? ' on' : ''}" data-rating="${rating}" aria-label="${rating} out of 5 stars" aria-pressed="${rating === state.rating}">${icon('star', {filled:rating <= state.rating})}</button>`).join('')}</div></fieldset>
        <label>Review (optional)<textarea name="comment" rows="3" maxlength="2000" placeholder="How’s the water? Is it easy to find?">${safe(mine?.comment ?? '')}</textarea></label>
        ${station ? hoursEditor(state.details?.id === station.id ? state.details.hours : []) : ''}`, mine ? 'Update review' : 'Post review'];
    }
    case 'suggest':
      return ['Suggest a location', `<p class="note">At the spot you picked on the map. A moderator checks each suggestion before it shows on the map.</p>
        ${input('name','Location name','text','maxlength="255" placeholder="e.g. Bottle filler at the Y"')}
        ${kindQuestion()}
        <label>Address (optional)<input name="address" maxlength="255" autocomplete="street-address"></label>
        ${hoursEditor([])}
        <label>Notes (optional)<textarea name="notes" rows="2" maxlength="500" placeholder="Where exactly, anything that helps"></textarea></label>`, 'Send to moderation'];
    case 'suggest-place':
      return ['Suggest a refill station', `<p><strong>${safe(state.place?.name ?? '')}</strong>${state.place?.address ? `<br><span class="muted">${safe(state.place.address)}</span>` : ''}</p>
        <p class="note">A moderator checks each suggestion before it shows on the map as a station.</p>
        ${kindQuestion()}
        ${hoursEditor([])}
        <label>Notes (optional)<textarea name="notes" rows="2" maxlength="500" placeholder="e.g. Next to the restrooms"></textarea></label>`, 'Send suggestion'];
    case 'moderate':
      if (state.queue === null) return ['Moderation queue', '<p class="muted">Loading suggestions…</p>', ''];
      if (queueProblem) return ['Moderation queue', `<p class="note">${safe(queueProblem)}</p>`, ''];
      return ['Moderation queue', state.queue.map(queueEntry).join('') || '<p class="empty">No suggestions waiting.</p>', ''];
    case 'login':
    case 'signup':
      return [name==='login'?'Log in to RefillMap':'Create your account', `<div class="segmented" role="group" aria-label="Log in or sign up"><button type="button" data-modal="login" aria-pressed="${name==='login'}">Log in</button><button type="button" data-modal="signup" aria-pressed="${name==='signup'}">Sign up</button></div>
        ${name==='signup'?input('username','Username','text','autocomplete="username" minlength="3" maxlength="30" pattern="[A-Za-z0-9_.\\-]{3,30}" title="3–30 letters, numbers, dots, dashes or underscores"'):''}
        ${name==='signup'?input('email','Email address','email','autocomplete="email" maxlength="254"')
          :input('login','Username or email','text','autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="254"')}
        ${name==='signup'?input('password','Password (at least 8 characters)','password','autocomplete="new-password" minlength="8" maxlength="128"'):input('password','Password','password','autocomplete="current-password" maxlength="128"')}
        ${name==='login'?'<button type="button" class="link" data-modal="reset">Forgot password?</button>':''}`, name==='login'?'Log in':'Create account'];
    case 'reset':
      return ['Reset password', `<p class="note">Coming soon: password reset emails aren’t set up yet.</p>${input('email','Email address','email')}`, 'Send reset link'];
  }
}

function openModal(name: Modal) {
  if (!dialog.open) opener = document.activeElement as HTMLElement | null;
  if (name==='review') state.rating = state.details?.reviews.find(review => review.username === state.user?.username)?.rating ?? 0;
  if (name==='report') {
    state.rating = 0;
    state.reportStatus = current()?.status ?? 'Working';
  }
  const [title,body,submit] = modalContent(name);
  dialog.innerHTML = `<div class="dialog-head"><h2 id="modal-title">${title}</h2><button type="button" class="close icon-button" data-action="close" aria-label="Close" title="Close">${icon('close')}</button></div>
    <form class="form" data-form="${name}"><p id="form-error" role="alert" hidden></p>${body}${submit?`<button class="primary" type="submit">${submit}</button>`:''}</form>`;
  if (name==='filters') {
    dialog.querySelector<HTMLSelectElement>('select[name=kind]')!.value = state.kind;
  }
  if (!dialog.open) dialog.showModal();
}

function clearSearch() {
  Object.assign(state,{selected:0,open:false,accessible:false,working:false,kind:'Water',minutes:0});
}

function selectStation(id: number) {
  if (state.view !== 'map') clearSearch();
  state.place = null;
  placing = false;
  sheetCollapsed = false; // show what they picked
  if (state.selected !== id) state.route = null;
  state.selected = id;
  state.view = 'map';
}

function action(name: string) {
  switch (name) {
    case 'back-map': Object.assign(state, {view:'map', selected:0, place:null, route:null}); resumeAfterSignIn=null; break;
    case 'open': state.open=!state.open; state.selected=0; break;
    case 'zoom-in': zoomBy(1); return;
    case 'zoom-out': zoomBy(-1); return;
    case 'locate': locateMe(); return;
    case 'north': resetNorth(); return;
    case 'nearest': {
      const done = setBusy(main.querySelector<HTMLButtonElement>('[data-action="nearest"]'), 'Finding you…');
      startLocation().then(result => {
        done();
        if (typeof result === 'string') notify(`${LOCATION_PROBLEMS[result]} Showing the nearest to downtown instead.`);
        // Nearest one not reported broken or closed (most have no reports yet).
        const nearest = visibleStations().find(station =>
          water(station) && station.status !== 'Broken' && station.status !== 'Closed' && station.open !== false);
        if (nearest) selectStation(nearest.id);
        else notify('No water stations match this search.');
        render();
        main.querySelector<HTMLElement>(nearest ? '.back' : '[data-action="nearest"]')?.focus();
      });
      return;
    }
    case 'directions': getDirections(); return;
    case 'sheet': if (!afterSheetDrag) setSheet(!sheetCollapsed); return;
    case 'end-route': state.route = null; break;
    case 'close': dialog.close(); return;
    case 'favorite': void setFavorite(state.selected, !state.saved.has(state.selected)); return;
    case 'logout': signOut(); return;
    case 'login-to-suggest': resumeAfterSignIn = 'place'; openModal('login'); return;
    case 'suggest-location': startPlacing(); return;
    case 'cancel-placing': placing = false; spot = null; break;
    case 'use-spot':
      if (!spot) return notify('Tap the map where the refill station is first.');
      openModal('suggest');
      return;
    case 'open-queue': openQueue(); return;
    case 'write-review':
      if (!state.user) {
        resumeAfterSignIn = 'review';
        openModal('login');
        return;
      }
      openModal('review');
      return;
    case 'retry-stats': void loadStats(); return;
    case 'clear-near': state.near = null; searchText = ''; searchFor = null; break;
    case 'clear-search-text':
      searchText = '';
      searchFor = null;
      main.querySelector<HTMLInputElement>('#search')?.focus();
      onSearchInput('');
      return;
    case 'toggle-normal-view':
      state.normalView = !state.normalView;
      if (state.normalView) localStorage.setItem(NORMAL_VIEW_KEY, '1');
      else localStorage.removeItem(NORMAL_VIEW_KEY);
      notify(state.normalView ? 'Showing the normal view.' : 'Showing the admin view.');
      break;
  }
  render();
  const replacement = main.querySelector<HTMLElement>(`[data-action="${name}"]`);
  replacement?.focus({preventScroll:true});
}

document.addEventListener('click', event=>{
  if (!(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>('button');
  if (!button) return;
  const {view,station,modal,action:actionName,remove,status,rating,approve,reject,statsView:statsMode,hoursMode:shape} = button.dataset;
  if (view) {
    state.view=view as View;
    state.selected=0;
    state.place=null;
    render();
    if (view === 'stats') void loadStats();
  } else if (station) {
    selectStation(Number(station));
    render();
    main.querySelector<HTMLElement>('.back')?.focus();
  } else if (modal) openModal(modal as Modal);
  else if (actionName) action(actionName);
  else if (remove) void setFavorite(Number(remove), false); else if (status) {
    state.reportStatus=status as Status;
    dialog.querySelectorAll<HTMLButtonElement>('[data-status]').forEach(option=>option.setAttribute('aria-pressed',String(option===button)));
  } else if (rating) {
    state.rating=Number(rating);
    dialog.querySelectorAll<HTMLButtonElement>('[data-rating]').forEach(star=>{
      const value=Number(star.dataset.rating);
      star.innerHTML=icon('star', {filled:value<=state.rating});
      star.classList.toggle('on', value<=state.rating);
      star.setAttribute('aria-pressed',String(value===state.rating));
    });
  } else if (approve || reject) {
    decide(Number(approve || reject), approve ? 'approve' : 'reject', button);
  } else if (shape) {
    setHoursMode(shape);
  } else if (statsMode) {
    statsTable = statsMode === 'table';
    render();
    main.querySelector<HTMLElement>(`[data-stats-view="${statsMode}"]`)?.focus();
  }
});

// The review form: a day's opening and closing times show only when it's set to Open.
dialog.addEventListener('change', event => {
  const select = event.target as HTMLSelectElement;
  if (!select.name?.startsWith('kind-')) return;
  const open = select.value === 'open';
  const row = select.closest<HTMLElement>('.hours-row');
  row?.classList.toggle('open', open);
  for (const time of row?.querySelectorAll<HTMLInputElement>('input[type=time]') ?? []) time.hidden = !open;
  if (open) row?.querySelector<HTMLInputElement>('input[type=time]')?.focus();
});

dialog.addEventListener('close',()=> {
  if (opener?.isConnected) opener.focus();
  else main.querySelector<HTMLElement>('h1')?.focus();
  opener = null;
});

dialog.addEventListener('submit',event=>{
  event.preventDefault();
  const form=event.target as HTMLFormElement;
  const data=new FormData(form);
  const value=(key:string)=>String(data.get(key)??'').trim();
  switch (form.dataset.form) {
    case 'filters':
      Object.assign(state,{view:'map',kind:value('kind'),minutes:Number(value('minutes')),accessible:data.has('accessible'),working:data.has('working'),hidePlaces:data.has('hide-places'),selected:0});
      if (state.hidePlaces) localStorage.setItem(HIDE_PLACES_KEY, '1');
      else localStorage.removeItem(HIDE_PLACES_KEY);
      break;
    case 'report': {
      const station=current();
      if (!station) return;
      station.status=state.reportStatus;
      state.reports.unshift({name:station.name,status:state.reportStatus,comment:value('comment')});
      if (state.reportStatus==='Broken') station.brokenReports++;
      notify('Report added to this demo session.');
      break;
    }
    case 'suggest':
      suggestSpot(form); // closes the dialog itself once sent
      return;
    case 'review':
      sendReview(form); // closes the dialog itself once sent
      return;
    case 'login':
    case 'signup':
      signIn(form, form.dataset.form as 'login' | 'signup'); // closes the dialog itself once signed in
      return;
    case 'suggest-place':
      suggestPlace(form); // closes the dialog itself once sent
      return;
    case 'reset':
      // TODO: needs a way to send email (and a reset-token table) before it can work.
      notify('Password reset isn’t linked yet.');
      break;
  }
  render();
  dialog.close();
});

// The search bar: typing, the arrow keys and Enter in the suggestions, Escape to close them.
main.addEventListener('input', event => {
  const target = event.target as HTMLInputElement;
  if (target.id === 'search') onSearchInput(target.value);
  else if (target.id === 'radius') onRadiusInput(target);
});
// The slider let go (or an arrow key): fetch the stations inside the new radius.
main.addEventListener('change', event => {
  const target = event.target as HTMLInputElement;
  if (target.id === 'radius' && state.near) void searchNear(state.near, Number(target.value));
});
main.addEventListener('focusin', event => {
  if ((event.target as HTMLElement).id !== 'search') return;
  searchOpen = true;
  updateSearchList();
});
main.addEventListener('focusout', event => {
  if ((event.target as HTMLElement).id !== 'search') return;
  window.setTimeout(() => {
    if (document.activeElement?.id === 'search') return;
    searchOpen = false;
    updateSearchList();
  }, 150);
});
main.addEventListener('keydown', event => {
  if ((event.target as HTMLElement).id !== 'search') return;
  const count = searchChoices().length;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    searchOpen = true;
    if (count) searchActive = event.key === 'ArrowDown' ? Math.min(searchActive + 1, count - 1) : Math.max(searchActive - 1, 0);
    updateSearchList();
    main.querySelector(`#search-option-${searchActive}`)?.scrollIntoView({block:'nearest'});
  } else if (event.key === 'Enter') {
    event.preventDefault();
    if (count) void chooseSearch(Math.max(searchActive, 0));
  } else if (event.key === 'Escape' && searchOpen) {
    searchOpen = false;
    updateSearchList();
  }
});
// The neighborhood chart's readout follows the pointer and keyboard focus.
main.addEventListener('pointerover', event => {
  const row = (event.target as Element).closest<HTMLElement>('.ranked-row');
  if (row) showChartTip(row);
});
main.addEventListener('focusin', event => {
  const row = (event.target as Element).closest<HTMLElement>('.ranked-row');
  if (row) showChartTip(row);
});
for (const type of ['pointerout', 'focusout'] as const) {
  main.addEventListener(type, event => {
    const row = (event.target as Element).closest('.ranked-row');
    if (row && !row.contains(event.relatedTarget as Node | null)) main.querySelector<HTMLElement>('.chart-tip')?.setAttribute('hidden', '');
  });
}
// A suggestion takes a click without the box losing focus first (which would close the list).
main.addEventListener('mousedown', event => {
  if ((event.target as Element).closest('[data-choice]')) event.preventDefault();
});
main.addEventListener('click', event => {
  const choice = (event.target as Element).closest<HTMLElement>('[data-choice]');
  if (choice) void chooseSearch(Number(choice.dataset.choice));
});

// Dragging the sheet's handle: the sheet follows the finger, then settles open or closed.
const sheetParts = () => {
  const layout = main.querySelector<HTMLElement>('.map-layout');
  const sheet = layout?.querySelector<HTMLElement>('.sidebar');
  const handle = sheet?.querySelector<HTMLElement>('.sheet-handle');
  return layout && sheet && handle ? {layout, sheet, travel: sheet.offsetHeight - handle.offsetHeight} : null;
};
main.addEventListener('pointerdown', event => {
  const handle = (event.target as Element).closest<HTMLElement>('.sheet-handle');
  const parts = sheetParts();
  if (!handle || !parts || !phone.matches || event.button !== 0) return;
  sheetDrag = {y:event.clientY, from:sheetCollapsed ? parts.travel : 0, moved:false};
  handle.setPointerCapture(event.pointerId);
});
main.addEventListener('pointermove', event => {
  const parts = sheetParts();
  if (!sheetDrag || !parts) return;
  const dy = event.clientY - sheetDrag.y;
  if (!sheetDrag.moved && Math.abs(dy) < 6) return; // still a tap
  sheetDrag.moved = true;
  const offset = Math.min(Math.max(sheetDrag.from + dy, 0), parts.travel);
  parts.layout.classList.add('sheet-dragging');
  parts.sheet.style.transform = `translateY(${offset}px)`;
  parts.layout.style.setProperty('--sheet-visible', `${parts.sheet.offsetHeight - offset}px`);
});
const endSheetDrag = (event: PointerEvent) => {
  const drag = sheetDrag;
  const parts = sheetParts();
  sheetDrag = null;
  if (!drag?.moved || !parts) return;
  parts.layout.classList.remove('sheet-dragging');
  parts.sheet.style.transform = '';
  parts.layout.style.removeProperty('--sheet-visible');
  const dy = event.type === 'pointercancel' ? 0 : event.clientY - drag.y; // cancelled: back where it was
  // A flick goes the way it was flicked; a slow drag settles at the nearer end.
  setSheet(Math.abs(dy) > 40 ? dy > 0 : drag.from + dy > parts.travel / 2);
  afterSheetDrag = true;
  setTimeout(() => { afterSheetDrag = false; });
};
main.addEventListener('pointerup', endSheetDrag);
main.addEventListener('pointercancel', endSheetDrag);
// Turning a tablet or resizing across the phone breakpoint: the sheet appears or goes.
phone.addEventListener('change', () => setBottomInset(sheetInset(), false));

onViewChange(loadPlaces);
onPlaceClick(selectPlace);
onCameraChange(syncMapControls);
// Allowed on an earlier visit: show the blue dot right away, without asking again, and start there,
// zoomed in as the locate button does (unless they've already moved the map or opened something).
navigator.permissions?.query({name:'geolocation'})
  .then(async permission => {
    if (permission.state !== 'granted') return;
    const fix = await startLocation();
    const untouched = state.view === 'map' && !state.selected && !state.place && !state.near && !placing && !mapMovedByHand();
    if (typeof fix !== 'string' && inBoston(fix) && untouched) flyToUser(fix.lat, fix.lng);
  })
  .catch(() => {});
render();
loadStations();
loadUser();
