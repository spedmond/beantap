import { camera, fitRoute, fitSearchArea, flyToUser, focusOn, mapCenter, mapMovedByHand, mountMap, onCameraChange, setPicking, showPickedSpot, onPlaceClick, onViewChange, PLACES_MIN_ZOOM, resetNorth, setBottomInset, showPins, showPlaces, showRoute, showSearchArea, showUserHeading, showUserLocation, zoomBy } from './map.js';
import { icon } from './icons.js';
const STATUS_NAMES = {
    working: 'Working',
    broken: 'Broken',
    dirty: 'Dirty',
    missing: 'Closed'
};
const main = document.querySelector('#main');
const dialog = document.querySelector('#dialog');
const notice = document.querySelector('#notice');
const statusIcons = {
    Working: 'check',
    Broken: 'close',
    Closed: 'minus',
    Dirty: 'alert'
};
const kinds = [
    'Bottle filler',
    'Fountain'
];
const statuses = Object.keys(statusIcons);
const water = (station)=>station.kind === 'Bottle filler' || station.kind === 'Fountain';
const NORMAL_VIEW_KEY = 'refillmap-normal-view';
const HIDE_PLACES_KEY = 'refillmap-hide-places';
const state = {
    view: 'map',
    selected: 0,
    place: null,
    route: null,
    open: false,
    accessible: false,
    working: false,
    kind: 'Water',
    minutes: 0,
    hidePlaces: localStorage.getItem(HIDE_PLACES_KEY) === '1',
    user: null,
    normalView: localStorage.getItem(NORMAL_VIEW_KEY) === '1',
    rating: 0,
    reportStatus: 'Working',
    saved: new Set(),
    reports: [],
    reviews: [],
    queue: null,
    near: null,
    stats: null,
    details: null,
    myReviews: null
};
let timer;
let opener = null;
let stations = [];
let loading = true;
let pinned = [];
let focused = 0;
let places = [];
let placeRequest = null;
let placeBox = '';
let resumeAfterSignIn = null;
let placing = false;
let spot = null;
let queueProblem = '';
let searchText = '';
let searchHits = [];
let searchFor = null;
let searchFailed = false;
let searchOpen = false;
let searchActive = -1;
let searchTimer = 0;
let searchRequest = null;
let addressHits = [];
let addressFor = null;
let addressPendingFor = null;
let addressFailed = false;
let addressesOff = false;
let addressRequest = null;
let detailsFor = 0;
let myReviewsFor = 0;
let queueLoading = false;
let statsProblem = '';
let statsLoading = false;
let statsTable = false;
const RADIUS = {
    min: 100,
    max: 2000,
    step: 50
};
const phone = matchMedia('(max-width: 720px)');
let sheetCollapsed = false;
let sheetDrag = null;
let afterSheetDrag = false;
const origin = {
    lat: 42.355,
    lng: -71.0656,
    label: 'downtown Boston'
};
const LOCATE_LABELS = {
    off: 'Show my location',
    locating: 'Finding your location',
    on: 'Center on my location',
    denied: 'Location is blocked',
    unavailable: 'Location unavailable'
};
const LOCATION_PROBLEMS = {
    denied: 'Location is blocked. Allow it in your browser’s settings to see where you are.',
    unavailable: 'Couldn’t find your location. Try again in a moment.'
};
const BOSTON = {
    south: 42.2,
    west: -71.2,
    north: 42.41,
    east: -70.95
};
const inBoston = ({ lat, lng })=>lat >= BOSTON.south && lat <= BOSTON.north && lng >= BOSTON.west && lng <= BOSTON.east;
let locationStatus = 'off';
let userPosition = null;
let watchId = null;
let waitingForFix = [];
let routing = false;
let compassHeading = null;
let gpsHeading = null;
let compassEvent = null;
let headingFrame = 0;
let shownHeading = null;
const MAGNETIC_DECLINATION = -14;
function milesBetween(a, b) {
    const rad = Math.PI / 180;
    const h = Math.sin((b.lat - a.lat) * rad / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin((b.lng - a.lng) * rad / 2) ** 2;
    return 3958.8 * 2 * Math.asin(Math.sqrt(h));
}
function measure() {
    for (const station of stations)station.miles = Number(milesBetween(origin, station).toFixed(1));
}
async function loadStations() {
    try {
        const response = await fetch('/api/stations');
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = await response.json();
        stations = body.stations.map((s)=>({
                id: s.id,
                name: s.name,
                lat: s.lat,
                lng: s.lng,
                seasonal: s.seasonal,
                kind: s.bottleFiller ? 'Bottle filler' : 'Fountain',
                status: s.status ? STATUS_NAMES[s.status] : undefined,
                neighborhood: '',
                miles: 0,
                rating: 0,
                accessible: false,
                brokenReports: 0
            }));
        measure();
    } catch  {
        notify("Couldn't load stations. Is the server running?");
    }
    loading = false;
    render();
}
const isStaff = ()=>state.user?.role === 'admin' || state.user?.role === 'moderator';
const staffView = ()=>isStaff() && !state.normalView;
const visiblePlaces = ()=>state.hidePlaces ? places.filter((place)=>place.id === state.place?.id) : places;
async function loadPlaces(view) {
    if (view.zoom < PLACES_MIN_ZOOM) return;
    placeRequest?.abort();
    placeRequest = new AbortController();
    const bbox = [
        view.west,
        view.south,
        view.east,
        view.north
    ].map((n)=>n.toFixed(5)).join(',');
    if (bbox === placeBox) return;
    try {
        const response = await fetch(`/api/places?bbox=${bbox}`, {
            signal: placeRequest.signal
        });
        if (!response.ok) return;
        places = (await response.json()).places;
        placeBox = bbox;
        showPlaces(visiblePlaces(), state.place?.id ?? 0);
    } catch  {}
}
function selectPlace(id) {
    const place = places.find((item)=>item.id === id);
    if (!place) return;
    const picking = placing;
    placing = false;
    spot = null;
    Object.assign(state, {
        view: 'map',
        selected: 0,
        place,
        route: state.route?.to === id ? state.route : null
    });
    resumeAfterSignIn = null;
    sheetCollapsed = false;
    render();
    if (picking) {
        if (place.suggested) notify('Someone already suggested this place. A moderator will look at it.');
        else openModal('suggest-place');
        return;
    }
    main.querySelector('.back')?.focus();
}
async function suggestPlace(form) {
    const place = state.place;
    if (!place) return;
    const error = form.querySelector('#form-error');
    const data = new FormData(form);
    const hours = hoursFromForm(data);
    if (typeof hours === 'string') {
        error.textContent = hours;
        error.hidden = false;
        return;
    }
    const done = setBusy(form.querySelector('button[type=submit]'), 'Sending…');
    try {
        const response = await fetch(`/api/places/${place.id}/suggestions`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                kind: data.get('kind'),
                notes: String(data.get('notes') ?? '').trim() || undefined,
                hours: hours.length ? hours : undefined
            })
        });
        const result = await response.json().catch(()=>({}));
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
    } catch  {
        error.textContent = 'Couldn’t reach the server. Is it running?';
        error.hidden = false;
    } finally{
        done();
    }
}
function startPlacing() {
    if (!state.user) {
        resumeAfterSignIn = 'spot';
        openModal('login');
        return;
    }
    Object.assign(state, {
        view: 'map',
        selected: 0,
        place: null,
        route: null
    });
    placing = true;
    spot = null;
    sheetCollapsed = true;
    render();
    const here = userPosition && inBoston(userPosition) ? userPosition : mapCenter();
    flyToUser(here.lat, here.lng);
    main.querySelector('[data-action="use-spot"]')?.focus({
        preventScroll: true
    });
}
function pickSpot(point) {
    if (!inBoston(point)) return notify('Pick a spot in Boston: RefillMap covers the city.');
    spot = point;
    render();
    main.querySelector('[data-action="use-spot"]')?.focus({
        preventScroll: true
    });
}
async function suggestSpot(form) {
    const error = form.querySelector('#form-error');
    const show = (message)=>{
        error.textContent = message;
        error.hidden = false;
    };
    if (!spot) return show('Put the pin on the map first.');
    const data = new FormData(form);
    const text = (key)=>String(data.get(key) ?? '').trim();
    const hours = hoursFromForm(data);
    if (typeof hours === 'string') return show(hours);
    const done = setBusy(form.querySelector('button[type=submit]'), 'Sending…');
    try {
        const response = await fetch('/api/submissions', {
            method: 'POST',
            headers: {
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                name: text('name'),
                kind: text('kind'),
                address: text('address') || undefined,
                notes: text('notes') || undefined,
                hours: hours.length ? hours : undefined,
                lat: spot.lat,
                lng: spot.lng
            })
        });
        const result = await response.json().catch(()=>({}));
        if (response.status === 401) state.user = null;
        if (!response.ok) return show(response.status === 401 ? 'Your session ended. Log in again to send it.' : problem(result, response.status));
        placing = false;
        spot = null;
        dialog.close();
        render();
        notify('Thanks! A moderator will check it before it shows on the map.');
    } catch  {
        show('Couldn’t reach the server. Is it running?');
    } finally{
        done();
    }
}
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
        const body = await response.json().catch(()=>({}));
        state.queue = body.submissions ?? [];
        queueProblem = response.ok ? '' : problem(body, response.status);
    } catch  {
        state.queue = [];
        queueProblem = 'Couldn’t reach the server. Is it running?';
    }
    queueLoading = false;
    if (dialog.open && dialog.querySelector('[data-form="moderate"]')) openModal('moderate');
    else if (state.view === 'account') render();
}
async function loadMyReviews() {
    try {
        const response = await fetch('/api/me/reviews');
        state.myReviews = response.ok ? (await response.json()).reviews : [];
    } catch  {
        state.myReviews = [];
    }
    if (state.view === 'account') render();
}
function queueEntry(item) {
    const place = item.place;
    const when = new Date(item.submittedAt).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric'
    });
    const type = item.kind ?? place?.kind ?? 'Bottle filler';
    const said = item.kind ? KIND_CHOICES.find(([value])=>value === item.kind)[1] : '';
    const byDay = new Map(item.hours.map((h)=>[
            h.day,
            h
        ]));
    return `<div class="panel queue-item">
    <h3>${safe(place?.name ?? 'A place that’s no longer listed')}</h3>
    <p class="muted">${place?.isNew ? 'New spot' : 'Place on the map'} · suggested by ${safe(item.submitter)} · ${when}</p>
    ${place?.address ? `<p>${safe(place.address)}</p>` : ''}
    ${said ? `<p>${icon('drop', {
        size: 14
    })}<span>They say it’s a <strong>${said.toLowerCase()}</strong>.</span></p>` : ''}
    ${item.hours.length ? `<div class="queue-hours"><p>${icon('clock', {
        size: 14
    })}<span>Opening hours they sent</span></p>
      <dl class="week">${WEEK.filter(([day])=>byDay.has(day)).map(([day, name])=>`<div><dt>${name}</dt><dd>${dayLine(byDay.get(day), '')}</dd></div>`).join('')}</dl></div>` : ''}
    ${item.notes ? `<p>“${safe(item.notes)}”</p>` : ''}
    <a class="link-out" href="https://www.google.com/maps/search/?api=1&amp;query=${item.lat},${item.lng}" target="_blank" rel="noopener">Check the spot on Google Maps</a>
    ${place ? `<label>Approve as<select data-kind-for="${item.id}">${KIND_CHOICES.map(([kind, label])=>`<option value="${kind}"${kind === type ? ' selected' : ''}>${label}</option>`).join('')}</select></label>` : ''}
    <div class="actions">${place ? `<button type="button" class="primary" data-approve="${item.id}">${icon('check')}Approve</button>` : ''}<button type="button" data-reject="${item.id}">Reject</button></div>
  </div>`;
}
async function decide(id, decision, button) {
    const item = state.queue?.find((entry)=>entry.id === id);
    const kind = dialog.querySelector(`[data-kind-for="${id}"]`)?.value;
    const done = setBusy(button, decision === 'approve' ? 'Approving…' : 'Rejecting…');
    try {
        const response = await fetch(`/api/submissions/${id}/${decision}`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json'
            },
            body: JSON.stringify(decision === 'approve' ? {
                kind
            } : {})
        });
        const result = await response.json().catch(()=>({}));
        if (!response.ok && response.status !== 409) {
            done();
            return notify(problem(result, response.status));
        }
        state.queue = (state.queue ?? []).filter((entry)=>entry.id !== id);
        openModal('moderate');
        dialog.querySelector('.close')?.focus();
        notify(!response.ok ? problem(result, response.status) : decision === 'approve' ? 'Approved. It’s on the map now.' : 'Rejected.');
        if (response.ok && decision === 'approve') {
            places = places.filter((dot)=>dot.id !== item?.place?.id);
            void loadStations();
        }
    } catch  {
        done();
        notify('Couldn’t reach the server. Is it running?');
    }
}
async function loadUser() {
    try {
        const response = await fetch('/api/me');
        if (!response.ok) return;
        state.user = (await response.json()).user;
        await loadFavorites();
        if (state.view === 'account') render();
    } catch  {}
}
async function loadFavorites() {
    try {
        const response = await fetch('/api/me/favorites');
        if (!response.ok) return;
        state.saved = new Set((await response.json()).favorites);
        render();
    } catch  {}
}
async function setFavorite(id, on) {
    if (!state.user) {
        resumeAfterSignIn = 'favorite';
        openModal('login');
        return;
    }
    if (on) state.saved.add(id);
    else state.saved.delete(id);
    render();
    try {
        const response = await fetch(`/api/me/favorites/${id}`, {
            method: on ? 'PUT' : 'DELETE'
        });
        if (response.ok) return;
        if (response.status === 401) state.user = null;
        notify(response.status === 401 ? 'Your session ended. Log in again to save stations.' : problem(await response.json().catch(()=>({})), response.status));
    } catch  {
        notify('Couldn’t reach the server. Is it running?');
    }
    if (on) state.saved.delete(id);
    else state.saved.add(id);
    render();
}
function problem(body, status) {
    const fields = Object.values(body.fields ?? {}).flat();
    if (fields.length) return fields.join(' ');
    if (body.error) return body.error;
    return status === 429 ? 'Too many attempts. Try again later.' : 'Something went wrong. Try again.';
}
async function signIn(form, mode) {
    const data = new FormData(form);
    const text = (key)=>String(data.get(key) ?? '').trim();
    const password = String(data.get('password') ?? '');
    const body = mode === 'signup' ? {
        username: text('username'),
        email: text('email'),
        password
    } : {
        login: text('login'),
        password
    };
    const error = form.querySelector('#form-error');
    const done = setBusy(form.querySelector('button[type=submit]'), mode === 'signup' ? 'Creating account…' : 'Logging in…');
    try {
        const response = await fetch(`/api/auth/${mode}`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json'
            },
            body: JSON.stringify(body)
        });
        const result = await response.json().catch(()=>({}));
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
        if (resumeAfterSignIn === 'favorite' && current()) void setFavorite(current().id, true);
        else if (resumeAfterSignIn === 'place' && state.place && !state.place.suggested) openModal('suggest-place');
        else if (resumeAfterSignIn === 'spot') startPlacing();
        else if (resumeAfterSignIn === 'review' && current()) openModal('review');
        resumeAfterSignIn = null;
    } catch  {
        error.textContent = 'Couldn’t reach the server. Is it running?';
        error.hidden = false;
    } finally{
        done();
    }
}
async function signOut() {
    const done = setBusy(main.querySelector('[data-action="logout"]'), 'Signing out…');
    try {
        const response = await fetch('/api/auth/logout', {
            method: 'POST'
        });
        if (!response.ok && response.status !== 401) throw new Error(`HTTP ${response.status}`);
        state.user = null;
        state.saved = new Set();
        state.myReviews = null;
        myReviewsFor = 0;
        render();
        notify('Signed out.');
        main.querySelector('h1')?.focus();
    } catch  {
        done();
        notify('Couldn’t sign out. Try again.');
    }
}
function settleFix(result) {
    for (const resolve of waitingForFix.splice(0))resolve(result);
}
function setLocationStatus(status) {
    locationStatus = status;
    syncMapControls();
}
function moveOrigin(position) {
    const moved = origin.label !== 'you' || milesBetween(origin, position) > 0.03;
    Object.assign(origin, {
        lat: position.lat,
        lng: position.lng,
        label: 'you'
    });
    if (!moved) return;
    measure();
    if (state.view === 'map' && !state.selected && !state.place) render();
}
function startLocation() {
    if (!('geolocation' in navigator)) {
        setLocationStatus('unavailable');
        return Promise.resolve('unavailable');
    }
    if (watchId !== null && userPosition) return Promise.resolve(userPosition);
    const next = new Promise((resolve)=>waitingForFix.push(resolve));
    if (watchId === null) {
        setLocationStatus('locating');
        watchId = navigator.geolocation.watchPosition((fix)=>{
            userPosition = {
                lat: fix.coords.latitude,
                lng: fix.coords.longitude,
                accuracy: fix.coords.accuracy
            };
            const { heading, speed } = fix.coords;
            gpsHeading = heading !== null && !Number.isNaN(heading) && (speed ?? 0) > 0.5 ? heading : null;
            showUserLocation(userPosition);
            if (routing) drawRoute();
            syncHeading();
            setLocationStatus('on');
            moveOrigin(userPosition);
            settleFix(userPosition);
        }, (error)=>{
            if (error.code === error.PERMISSION_DENIED) {
                if (watchId !== null) navigator.geolocation.clearWatch(watchId);
                watchId = null;
                userPosition = null;
                showUserLocation(null);
                setLocationStatus('denied');
                settleFix('denied');
            } else {
                if (locationStatus !== 'on') setLocationStatus('unavailable');
                settleFix('unavailable');
            }
        }, {
            enableHighAccuracy: true,
            maximumAge: 10_000,
            timeout: 20_000
        });
    }
    return next;
}
async function locateMe() {
    const result = await startLocation();
    if (typeof result === 'string') return notify(LOCATION_PROBLEMS[result]);
    if (!inBoston(result)) return notify('You’re outside Boston, so the map stays on the city.');
    flyToUser(result.lat, result.lng);
}
const locateIcon = ()=>locationStatus === 'locating' ? '<span class="spinner" aria-hidden="true"></span>' : icon(locationStatus === 'on' ? 'locateFixed' : locationStatus === 'off' ? 'locate' : 'locateOff');
function syncMapControls(view = camera()) {
    const locate = main.querySelector('[data-action="locate"]');
    if (locate) {
        locate.innerHTML = locateIcon();
        locate.setAttribute('aria-label', LOCATE_LABELS[locationStatus]);
        locate.title = LOCATE_LABELS[locationStatus];
    }
    main.querySelector('[data-action="north"] .icon')?.style.setProperty('transform', `rotate(${-view.bearing}deg)`);
    const zoomIn = main.querySelector('[data-action="zoom-in"]');
    const zoomOut = main.querySelector('[data-action="zoom-out"]');
    if (zoomIn) zoomIn.disabled = view.atMaxZoom;
    if (zoomOut) zoomOut.disabled = view.atMinZoom;
}
const normalize = (degrees)=>(degrees % 360 + 360) % 360;
const angleBetween = (a, b)=>Math.abs(normalize(a - b + 180) - 180);
function onOrientation(event) {
    const ios = event.webkitCompassHeading;
    const magnetic = typeof ios === 'number' && !Number.isNaN(ios) ? ios : event.absolute && event.alpha !== null ? 360 - event.alpha : null;
    if (magnetic === null) return;
    compassHeading = normalize(magnetic + (screen.orientation?.angle ?? 0) + MAGNETIC_DECLINATION);
    if (!headingFrame) headingFrame = requestAnimationFrame(syncHeading);
}
function startCompass() {
    if (compassEvent || typeof DeviceOrientationEvent === 'undefined') return;
    const listen = (name)=>{
        if (compassEvent) return;
        compassEvent = name;
        window.addEventListener(name, onOrientation);
    };
    const best = 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation';
    const ask = DeviceOrientationEvent.requestPermission;
    if (typeof ask === 'function') {
        ask.call(DeviceOrientationEvent).then((answer)=>{
            if (answer === 'granted') listen(best);
        }).catch(()=>{});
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
function offsetFrom(from, [lng, lat]) {
    const x = (lng - from.lng) * 111_320 * Math.cos(from.lat * Math.PI / 180);
    const y = (lat - from.lat) * 110_574;
    return {
        x,
        y,
        meters: Math.hypot(x, y)
    };
}
function routeFromHere(line, from) {
    let best = {
        meters: Infinity,
        index: 0,
        point: line[0]
    };
    for(let i = 0; i < line.length - 1; i++){
        const a = offsetFrom(from, line[i]), b = offsetFrom(from, line[i + 1]);
        const dx = b.x - a.x, dy = b.y - a.y;
        const length2 = dx * dx + dy * dy;
        const t = length2 ? Math.max(0, Math.min(1, -(a.x * dx + a.y * dy) / length2)) : 0;
        const meters = Math.hypot(a.x + t * dx, a.y + t * dy);
        if (meters < best.meters) {
            const [[lng1, lat1], [lng2, lat2]] = [
                line[i],
                line[i + 1]
            ];
            best = {
                meters,
                index: i,
                point: [
                    lng1 + t * (lng2 - lng1),
                    lat1 + t * (lat2 - lat1)
                ]
            };
        }
    }
    return [
        [
            from.lng,
            from.lat
        ],
        best.point,
        ...line.slice(best.index + 1)
    ];
}
function routePoints() {
    const target = current() ?? state.place;
    const points = state.route?.coordinates ?? [];
    return target ? [
        ...points,
        [
            target.lng,
            target.lat
        ]
    ] : points;
}
function drawRoute() {
    const line = routing ? routePoints() : null;
    showRoute(line && userPosition ? routeFromHere(line, userPosition) : line);
}
function routeHeading(from) {
    const line = routePoints();
    if (!line.length) return null;
    const offsets = routeFromHere(line, from).slice(1).map((point)=>offsetFrom(from, point));
    const ahead = offsets.find((point)=>point.meters >= 10) ?? offsets[offsets.length - 1];
    if (ahead.meters < 2) return null;
    return normalize(Math.atan2(ahead.x, ahead.y) * 180 / Math.PI);
}
function syncHeading() {
    headingFrame = 0;
    const heading = routing && userPosition ? compassHeading ?? gpsHeading ?? routeHeading(userPosition) : null;
    if (heading === shownHeading) return;
    if (heading !== null && shownHeading !== null && angleBetween(heading, shownHeading) < 2) return;
    shownHeading = heading;
    showUserHeading(heading);
}
const googleMapsUrl = (to)=>`https://www.google.com/maps/dir/?api=1&destination=${to.lat},${to.lng}&travelmode=walking`;
function walkTime(seconds) {
    const minutes = Math.max(1, Math.round(seconds / 60));
    if (minutes < 60) return `${minutes} min walk`;
    return minutes % 60 ? `${Math.floor(minutes / 60)} hr ${minutes % 60} min walk` : `${minutes / 60} hr walk`;
}
function walkDistance(meters) {
    const miles = meters / 1609.344;
    if (miles < 0.1) return `${Math.max(10, Math.round(meters * 3.28084 / 10) * 10)} ft`;
    return `${miles < 10 ? miles.toFixed(1) : Math.round(miles)} mi`;
}
async function getDirections() {
    const target = current() ?? state.place;
    if (!target) return;
    startCompass();
    const done = setBusy(main.querySelector('[data-action="directions"]'), 'Finding a route…');
    const where = await startLocation();
    if (typeof where === 'string') {
        done();
        return notify(`Directions start from where you are. ${LOCATION_PROBLEMS[where]}`);
    }
    try {
        const response = await fetch(`/api/directions?from=${where.lat.toFixed(6)},${where.lng.toFixed(6)}&to=${target.id}`);
        const body = await response.json().catch(()=>({}));
        done();
        if (response.status === 503 && body.reason === 'not_configured') {
            window.open(googleMapsUrl(target), '_blank', 'noopener');
            return;
        }
        if (!response.ok || !body.route) return notify(body.error ?? 'Couldn’t get directions. Try again in a moment.');
        if ((current() ?? state.place)?.id !== target.id) return;
        state.route = {
            ...body.route,
            to: target.id
        };
        render();
        if (phone.matches) {
            setSheet(true);
            main.querySelector('.sheet-handle')?.focus({
                preventScroll: true
            });
        } else {
            main.querySelector('.route')?.focus({
                preventScroll: true
            });
        }
        fitRoute();
    } catch  {
        done();
        notify('Couldn’t reach the server. Is it running?');
    }
}
function routePanel(target) {
    const route = state.route;
    if (route?.to !== target.id) return '';
    return `<section class="route" tabindex="-1" aria-label="Walking directions">
    <div class="spread"><p><strong>${walkTime(route.duration)}</strong> <span class="muted">· ${walkDistance(route.distance)}</span></p>
      <button class="link" data-action="end-route">End directions</button></div>
    ${route.steps.length ? `<ol class="steps">${route.steps.map((step)=>`<li><span>${safe(step.instruction)}</span><span class="muted">${step.distance ? walkDistance(step.distance) : ''}</span></li>`).join('')}</ol>` : ''}
    <a class="link-out" href="${googleMapsUrl(target)}" target="_blank" rel="noopener">Open in Google Maps</a>
  </section>`;
}
function setBusy(button, label) {
    if (!button) return ()=>{};
    const before = button.innerHTML;
    button.disabled = true;
    button.innerHTML = `<span class="spinner" aria-hidden="true"></span>${label}`;
    return ()=>{
        if (!button.isConnected) return;
        button.disabled = false;
        button.innerHTML = before;
    };
}
function safe(value) {
    const span = document.createElement('span');
    span.textContent = value;
    return span.innerHTML.replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}
function notify(message) {
    clearTimeout(timer);
    notice.textContent = message;
    notice.hidden = false;
    timer = window.setTimeout(()=>{
        notice.hidden = true;
    }, 4500);
}
function chip(status) {
    if (!status) return '<span class="chip unreported">No reports yet</span>';
    return `<span class="chip ${status.toLowerCase()}">${icon(statusIcons[status], {
        size: 12
    })}${status}</span>`;
}
const meters = (m)=>m < 1000 ? `${m} m` : `${Number((m / 1000).toFixed(1))} km`;
const distance = (station)=>{
    const away = state.near?.found?.get(station.id);
    if (away !== undefined) return `${meters(away)} · ${away < 40 ? 'under 1' : Math.round(away / 80)} min walk`;
    return `${station.miles} mi · ${Math.max(1, Math.round(station.miles * 20))} min walk`;
};
const stars = (rating)=>`<span class="rating" aria-label="${rating} out of 5 stars">${[
        1,
        2,
        3,
        4,
        5
    ].map((n)=>icon('star', {
            size: 14,
            filled: n <= rating
        })).join('')}</span>`;
function describe(station) {
    const kind = station.name.startsWith(station.kind) ? '' : station.kind;
    return [
        station.neighborhood,
        kind,
        station.seasonal ? 'Seasonal' : ''
    ].filter(Boolean).join(' · ');
}
function current() {
    return stations.find((station)=>station.id === state.selected);
}
function visibleStations() {
    const found = state.near?.found;
    return stations.filter((station)=>(!state.near || found?.has(station.id)) && (state.kind === 'All' || (state.kind === 'Water' ? water(station) : state.kind === station.kind)) && (!state.open || station.open !== false) && (!state.accessible || station.accessible) && (!state.working || station.status === 'Working') && (!state.minutes || station.miles * 20 <= state.minutes)).sort((a, b)=>found ? found.get(a.id) - found.get(b.id) : a.miles - b.miles);
}
function stationCard(station) {
    return `<button class="station ${state.selected === station.id ? 'active' : ''}" data-station="${station.id}">
    <span class="station-title">${safe(station.name)}</span>
    <span class="station-meta">${[
        describe(station),
        distance(station)
    ].filter(Boolean).join(' · ')}</span>
    ${station.status ? chip(station.status) : ''}
  </button>`;
}
const skeletonCards = ()=>Array.from({
        length: 6
    }, ()=>'<div class="station skeleton" aria-hidden="true"><span class="bone title"></span><span class="bone meta"></span></div>').join('');
const PIN = `<svg width="36" height="46" viewBox="0 0 36 46"><path d="M18 44.5S33 29 33 18A15 15 0 0 0 3 18c0 11 15 26.5 15 26.5Z" fill="#086887" stroke="#fff" stroke-width="2.5"/><circle cx="18" cy="18" r="5.5" fill="#fff"/></svg>`;
function mapPanel(items) {
    pinned = items;
    const filtersOn = [
        state.kind !== 'Water',
        state.minutes > 0,
        state.accessible,
        state.working,
        state.hidePlaces
    ].filter(Boolean).length;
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
const WEEK = [
    [
        2,
        'Monday'
    ],
    [
        3,
        'Tuesday'
    ],
    [
        4,
        'Wednesday'
    ],
    [
        5,
        'Thursday'
    ],
    [
        6,
        'Friday'
    ],
    [
        7,
        'Saturday'
    ],
    [
        1,
        'Sunday'
    ]
];
function clock(time) {
    const [h, m] = time.split(':').map(Number);
    return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'AM' : 'PM'}`;
}
const isClosedDay = (hours)=>!hours.is24h && hours.open === hours.close;
const dayLine = (hours, missing)=>!hours ? missing : isClosedDay(hours) ? 'Closed' : hours.is24h ? 'Open 24 hours' : `${clock(hours.open)} – ${clock(hours.close)}`;
const missingDay = (all)=>all.some((h)=>!h.sentBy) ? 'Closed' : 'Not listed';
function bostonNow() {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
    }).formatToParts(new Date());
    const get = (type)=>parts.find((part)=>part.type === type).value;
    const day = [
        'Sun',
        'Mon',
        'Tue',
        'Wed',
        'Thu',
        'Fri',
        'Sat'
    ].indexOf(get('weekday')) + 1;
    return {
        day,
        minutes: Number(get('hour')) * 60 + Number(get('minute'))
    };
}
const minutesOf = (time)=>Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
function openStatus(hours) {
    const { day, minutes } = bostonNow();
    const today = hours.find((h)=>h.day === day);
    const yesterday = hours.find((h)=>h.day === (day === 1 ? 7 : day - 1));
    if (today?.is24h) return 'Open 24 hours today';
    if (yesterday && !yesterday.is24h && minutesOf(yesterday.close) < minutesOf(yesterday.open) && minutes < minutesOf(yesterday.close)) {
        return `Open now · until ${clock(yesterday.close)}`;
    }
    if (!today) return missingDay(hours) === 'Closed' ? 'Closed today' : 'Today’s hours aren’t listed';
    if (isClosedDay(today)) return 'Closed today';
    const open = minutesOf(today.open), close = minutesOf(today.close);
    if (minutes >= open && (close <= open || minutes < close)) return `Open now · until ${clock(today.close)}`;
    return minutes < open ? `Closed now · opens ${clock(today.open)}` : 'Closed now';
}
function hoursFact(station) {
    const details = state.details?.id === station.id ? state.details : null;
    if (!details) return `<li>${icon('clock')}<span class="muted">Loading opening hours…</span></li>`;
    if (!details.hours.length) {
        return `<li>${icon('clock')}<span>Opening hours aren’t listed yet. Know them? Add them with a review.</span></li>`;
    }
    const byDay = new Map(details.hours.map((h)=>[
            h.day,
            h
        ]));
    const sent = details.hours.filter((h)=>h.sentBy).sort((a, b)=>(b.sentAt ?? '').localeCompare(a.sentAt ?? ''))[0];
    const source = !sent ? 'Hours from OpenStreetMap.' : `Hours updated by ${safe(sent.sentBy)} on ${new Date(sent.sentAt).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric'
    })}${details.hours.some((h)=>!h.sentBy) ? ', the rest from OpenStreetMap' : ''}.`;
    return `<li>${icon('clock')}<div class="hours"><strong>${openStatus(details.hours)}</strong>
    <dl class="week">${WEEK.map(([day, name])=>`<div${day === bostonNow().day ? ' class="today"' : ''}><dt>${name}</dt><dd>${dayLine(byDay.get(day), missingDay(details.hours))}</dd></div>`).join('')}</dl>
    <small>${source}</small></div></li>`;
}
async function loadDetails(id) {
    try {
        const response = await fetch(`/api/stations/${id}/details`);
        if (!response.ok) return;
        const body = await response.json();
        state.details = {
            id,
            ...body
        };
        if (current()?.id === id && !dialog.open) render();
    } catch  {}
}
function reviewsFor(station) {
    const details = state.details?.id === station.id ? state.details : null;
    const write = `<button data-action="write-review">${icon('star')}Write a review</button>`;
    if (!details) return `<p class="muted">Loading reviews…</p>`;
    const mine = details.reviews.find((review)=>review.username === state.user?.username);
    const list = details.reviews.map((review)=>`<div class="review">
      <div class="review-head">${stars(review.rating)}<span class="muted">${safe(review.username)} · ${new Date(review.createdAt).toLocaleDateString('en-US', {
            month: 'short',
            day: 'numeric',
            year: 'numeric'
        })}</span></div>
      ${review.comment ? `<p>${safe(review.comment)}</p>` : ''}
      ${review.hoursDays ? `<small class="muted">${icon('clock', {
            size: 12
        })}Sent opening hours for ${review.hoursDays === 7 ? 'the week' : `${review.hoursDays} ${review.hoursDays === 1 ? 'day' : 'days'}`}</small>` : ''}
    </div>`).join('');
    return `${list || '<p class="muted">No reviews yet.</p>'}<div class="actions">${mine ? write.replace('Write a review', 'Edit your review') : write}</div>`;
}
let hoursStart = new Map();
function dayChoices(hours) {
    const byDay = new Map(hours.map((h)=>[
            h.day,
            h
        ]));
    const missing = hours.length && missingDay(hours) === 'Closed' ? 'closed' : '';
    return new Map(WEEK.map(([day])=>{
        const h = byDay.get(day);
        const choice = !h ? {
            kind: missing,
            open: '',
            close: ''
        } : isClosedDay(h) ? {
            kind: 'closed',
            open: '',
            close: ''
        } : h.is24h ? {
            kind: '24h',
            open: '',
            close: ''
        } : {
            kind: 'open',
            open: h.open,
            close: h.close
        };
        return [
            day,
            choice
        ];
    }));
}
function hoursMode(choices) {
    const days = [
        ...choices.values()
    ];
    if (days.every((d)=>d.kind === '')) return 'unknown';
    if (days.every((d)=>d.kind === '24h')) return 'always';
    if (days.every((d)=>d.kind === 'open' && d.open === days[0].open && d.close === days[0].close)) return 'same';
    return 'byday';
}
const MODES = [
    [
        'unknown',
        'Not sure'
    ],
    [
        'always',
        '24/7'
    ],
    [
        'same',
        'Same daily'
    ],
    [
        'byday',
        'By day'
    ]
];
function hoursEditor(hours) {
    hoursStart = dayChoices(hours);
    const mode = hoursMode(hoursStart);
    const firstOpen = [
        ...hoursStart.values()
    ].find((d)=>d.kind === 'open');
    const option = (value, label, kind)=>`<option value="${value}"${value === kind ? ' selected' : ''}>${label}</option>`;
    const rows = WEEK.map(([day, name])=>{
        const d = hoursStart.get(day);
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
      <div class="segmented" role="group" aria-label="Opening hours">${MODES.map(([value, label])=>`<button type="button" data-hours-mode="${value}" aria-pressed="${value === mode}">${label}</button>`).join('')}</div>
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
function setHoursMode(mode) {
    dialog.querySelectorAll('[data-hours-mode]').forEach((button)=>button.setAttribute('aria-pressed', String(button.dataset.hoursMode === mode)));
    dialog.querySelector('[name="hours-mode"]').value = mode;
    dialog.querySelectorAll('.hours-body [data-pane]').forEach((pane)=>{
        pane.hidden = pane.dataset.pane !== mode;
    });
}
function hoursFromForm(data) {
    const text = (key)=>String(data.get(key) ?? '');
    const mode = text('hours-mode');
    const wanted = new Map();
    for (const [day, name] of WEEK){
        if (mode === 'always') wanted.set(day, {
            kind: '24h',
            open: '',
            close: ''
        });
        else if (mode === 'same') {
            if (!text('same-open') || !text('same-close')) return 'Fill in when it opens and closes.';
            wanted.set(day, {
                kind: 'open',
                open: text('same-open'),
                close: text('same-close')
            });
        } else if (mode === 'byday') {
            const kind = text(`kind-${day}`);
            if (kind === 'open' && (!text(`open-${day}`) || !text(`close-${day}`))) return `Fill in when it opens and closes on ${name}.`;
            wanted.set(day, {
                kind,
                open: kind === 'open' ? text(`open-${day}`) : '',
                close: kind === 'open' ? text(`close-${day}`) : ''
            });
        }
    }
    return [
        ...wanted
    ].filter(([day, d])=>{
        const was = hoursStart.get(day);
        return d.kind !== '' && !(was && was.kind === d.kind && was.open === d.open && was.close === d.close);
    }).map(([day, d])=>d.kind === 'open' ? {
            day,
            kind: 'open',
            open: d.open,
            close: d.close
        } : {
            day,
            kind: d.kind
        });
}
async function sendReview(form) {
    const station = current();
    const error = form.querySelector('#form-error');
    const show = (message)=>{
        error.textContent = message;
        error.hidden = false;
    };
    if (!station) return;
    if (!state.rating) {
        dialog.querySelector('[data-rating]')?.focus();
        return show('Choose a star rating.');
    }
    const data = new FormData(form);
    const hours = hoursFromForm(data);
    if (typeof hours === 'string') return show(hours);
    const done = setBusy(form.querySelector('button[type=submit]'), 'Sending…');
    try {
        const response = await fetch(`/api/stations/${station.id}/reviews`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                rating: state.rating,
                comment: String(data.get('comment') ?? '').trim() || undefined,
                hours: hours.length ? hours : undefined
            })
        });
        const result = await response.json().catch(()=>({}));
        if (response.status === 401) state.user = null;
        if (!response.ok) return show(response.status === 401 ? 'Your session ended. Log in again to send it.' : problem(result, response.status));
        dialog.close();
        myReviewsFor = 0;
        await loadDetails(station.id);
        render();
        notify(hours.length ? 'Thanks! Your review and the opening hours are up.' : 'Thanks! Your review is up.');
    } catch  {
        show('Couldn’t reach the server. Is it running?');
    } finally{
        done();
    }
}
function placeDetail(place) {
    const suggest = place.suggested ? '' : state.user ? `<button class="primary" data-modal="suggest-place">${icon('plus')}Suggest as refill station</button>` : `<button class="primary" data-action="login-to-suggest">${icon('plus')}Log in to suggest</button>`;
    return `<button class="back" data-action="back-map">${icon('back')}All stations</button>
    <div class="detail-head"><h1>${safe(place.name)}</h1></div>
    <p class="detail-meta">${place.address ? safe(place.address) : 'No address listed'}</p>
    <div class="actions">${suggest}<button data-action="directions">${icon('directions')}Directions</button></div>
    ${routePanel(place)}
    <ul class="facts"><li>${icon(place.suggested ? 'clock' : 'drop')}<span>${place.suggested ? 'Suggested as a refill station. A moderator will review it.' : 'Not a known refill station. If it has a fountain or bottle filler, suggest it so others can find it.'}</span></li></ul>`;
}
const radiusLabel = (radius)=>`${meters(radius)} · ${Math.max(1, Math.round(radius / 80))} min walk`;
const radiusFill = (radius)=>`${(radius - RADIUS.min) / (RADIUS.max - RADIUS.min) * 100}%`;
function nearHead(items) {
    const near = state.near;
    const count = !near.found || near.loading ? 'Finding stations…' : `${items.length} ${items.length === 1 ? 'station' : 'stations'} within ${meters(near.radius)}, nearest first`;
    return `<div class="section-head"><div class="spread"><h2>Near ${safe(near.label)}</h2><button class="link" data-action="clear-near">Clear search</button></div>
      <p class="muted" role="status">${count}</p></div>
    <div class="radius">
      <label for="radius">Within <strong data-radius-label>${radiusLabel(near.radius)}</strong></label>
      <input id="radius" type="range" min="${RADIUS.min}" max="${RADIUS.max}" step="${RADIUS.step}" value="${near.radius}"
        aria-valuetext="${meters(near.radius)}" style="--fill:${radiusFill(near.radius)}">
      <div class="radius-scale" aria-hidden="true"><span>${meters(RADIUS.min)}</span><span>${meters(RADIUS.max)}</span></div>
    </div>`;
}
function onRadiusInput(slider) {
    const near = state.near;
    if (!near) return;
    const radius = Number(slider.value);
    near.radius = radius;
    slider.style.setProperty('--fill', radiusFill(radius));
    slider.setAttribute('aria-valuetext', meters(radius));
    const label = main.querySelector('[data-radius-label]');
    if (label) label.textContent = radiusLabel(radius);
    showSearchArea({
        lat: near.lat,
        lng: near.lng,
        radius
    }, PIN);
}
function searchBar() {
    return `<div class="map-search" role="search">
    <span class="search-icon">${icon('search')}</span>
    <input id="search" type="search" role="combobox" aria-label="Search a place or address" aria-autocomplete="list"
      aria-controls="search-results" aria-expanded="false" autocomplete="off" spellcheck="false"
      placeholder="Search a place or address" value="${safe(searchText)}">
    <button type="button" class="icon-button search-clear" data-action="clear-search-text" aria-label="Clear search" title="Clear search">${icon('close', {
        size: 16
    })}</button>
    <ul id="search-results" class="search-results" role="listbox" aria-label="Places" hidden></ul>
  </div>`;
}
function searchChoices() {
    const text = searchText.trim();
    if (!text) return [
        'me'
    ];
    const places = searchFor === text ? searchHits : [];
    const addresses = addressFor === text ? addressHits : [];
    return /^\d/.test(text) ? [
        ...addresses,
        ...places
    ] : [
        ...places,
        ...addresses
    ];
}
function updateSearchList() {
    const input = main.querySelector('#search');
    const list = main.querySelector('#search-results');
    if (!input || !list) return;
    const text = searchText.trim();
    const choices = searchChoices();
    const lookingUp = addressPendingFor === text;
    const status = text.length < 2 ? '' : searchFor !== text ? 'Searching…' : lookingUp ? 'Looking up addresses…' : choices.length ? '' : searchFailed || addressFailed && addressFor === text ? 'Search isn’t working right now. Try again in a moment.' : addressesOff ? 'No places found. Try another name.' : 'No places or addresses found. Try a house number and street.';
    const group = (choice)=>choice !== 'me' && choice.isAddress ? 'Addresses' : 'Places';
    const mixed = new Set(choices.map(group)).size > 1;
    list.innerHTML = choices.map((choice, i)=>{
        const body = choice === 'me' ? `${icon('locate')}<span><strong>Near your location</strong><small>Stations around where you are</small></span>` : choice.isAddress ? `${icon('pin')}<span><strong>${safe(choice.name)}</strong><small>${safe(choice.address ?? 'Address')}</small></span>` : `${icon(choice.isStation ? 'drop' : 'map')}<span><strong>${safe(choice.name)}</strong><small>${safe([
            choice.isStation ? 'Refill station' : '',
            choice.address ?? (choice.isStation ? '' : 'Place')
        ].filter(Boolean).join(' · '))}</small></span>`;
        const heading = mixed && (i === 0 || group(choices[i - 1]) !== group(choice)) ? `<li class="search-heading" role="presentation">${group(choice)}</li>` : '';
        return `${heading}<li id="search-option-${i}" role="option" data-choice="${i}" aria-selected="${i === searchActive}">${body}</li>`;
    }).join('') + (status ? `<li class="search-status" role="status">${status}</li>` : '');
    const show = searchOpen && (choices.length > 0 || status !== '');
    list.hidden = !show;
    input.setAttribute('aria-expanded', String(show));
    if (searchActive >= 0 && show) input.setAttribute('aria-activedescendant', `search-option-${searchActive}`);
    else input.removeAttribute('aria-activedescendant');
}
function onSearchInput(value) {
    searchText = value;
    searchActive = -1;
    searchOpen = true;
    window.clearTimeout(searchTimer);
    const text = value.trim();
    if (addressPendingFor && addressPendingFor !== text) {
        addressRequest?.abort();
        addressPendingFor = null;
    }
    if (text.length >= 2 && text !== searchFor) searchTimer = window.setTimeout(()=>void runSearch(text), 250);
    updateSearchList();
}
async function runSearch(text) {
    searchRequest?.abort();
    searchRequest = new AbortController();
    const center = mapCenter();
    try {
        const response = await fetch(`/api/search?q=${encodeURIComponent(text)}&lat=${center.lat.toFixed(5)}&lng=${center.lng.toFixed(5)}`, {
            signal: searchRequest.signal
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        searchHits = (await response.json()).results;
        searchFailed = false;
    } catch (error) {
        if (error.name === 'AbortError') return;
        searchHits = [];
        searchFailed = true;
    }
    searchFor = text;
    updateSearchList();
    if (!addressesOff && text.length >= 3 && (/\d/.test(text) || searchHits.length < 3)) void lookUpAddresses(text);
}
async function lookUpAddresses(text) {
    addressRequest?.abort();
    addressRequest = new AbortController();
    addressPendingFor = text;
    updateSearchList();
    const center = mapCenter();
    try {
        const response = await fetch(`/api/geocode?q=${encodeURIComponent(text)}&lat=${center.lat.toFixed(4)}&lng=${center.lng.toFixed(4)}`, {
            signal: addressRequest.signal
        });
        const body = await response.json().catch(()=>({}));
        if (response.status === 503 && body.reason === 'not_configured') addressesOff = true;
        addressFailed = !response.ok && !addressesOff;
        const repeats = (hit)=>searchHits.some((place)=>place.name.toLowerCase() === hit.name.toLowerCase() && milesBetween(place, hit) < 0.1);
        addressHits = (body.results ?? []).filter((hit)=>!repeats(hit)).map((hit, i)=>({
                id: -1 - i,
                name: hit.name,
                address: hit.area,
                lat: hit.lat,
                lng: hit.lng,
                isStation: false,
                isAddress: true
            }));
    } catch (error) {
        if (error.name === 'AbortError') return;
        addressHits = [];
        addressFailed = true;
    }
    addressFor = text;
    addressPendingFor = null;
    updateSearchList();
}
async function chooseSearch(index) {
    const choice = searchChoices()[index];
    if (!choice) return;
    searchOpen = false;
    searchActive = -1;
    main.querySelector('#search')?.blur();
    if (choice === 'me') {
        const where = await startLocation();
        if (typeof where === 'string') return notify(LOCATION_PROBLEMS[where]);
        if (!inBoston(where)) return notify('You’re outside Boston, so there are no stations around you to show.');
        searchText = 'Your location';
        return searchNear({
            label: 'your location',
            lat: where.lat,
            lng: where.lng
        });
    }
    searchText = choice.name;
    if (choice.isStation && stations.some((station)=>station.id === choice.id)) {
        state.near = null;
        selectStation(choice.id);
        render();
        main.querySelector('.back')?.focus();
        return;
    }
    searchNear({
        label: choice.name,
        lat: choice.lat,
        lng: choice.lng
    });
}
function edgePadding() {
    const box = (selector)=>main.querySelector(selector)?.getBoundingClientRect();
    const map = box('.map');
    if (!map) return undefined;
    const gap = 16;
    const inset = sheetInset();
    const top = Math.max(map.top, box('.map-search')?.bottom ?? 0, box('.map-tools')?.bottom ?? 0);
    const bottom = Math.min(map.bottom - inset, box('.maplibregl-ctrl-bottom-left')?.top ?? Infinity);
    const controls = box('.map-controls');
    return {
        top: top - map.top + gap,
        bottom: map.bottom - inset - bottom + gap,
        left: gap,
        right: controls ? map.right - controls.left + gap : gap
    };
}
async function searchNear(center, radius = state.near?.radius ?? 500) {
    const previous = state.near;
    const sameSpot = previous?.lat === center.lat && previous?.lng === center.lng;
    const near = {
        label: center.label,
        lat: center.lat,
        lng: center.lng,
        radius,
        found: sameSpot ? previous.found : null,
        loading: true
    };
    Object.assign(state, {
        view: 'map',
        selected: 0,
        place: null,
        route: null,
        near
    });
    placing = false;
    if (!sameSpot) sheetCollapsed = false;
    render();
    fitSearchArea(edgePadding());
    try {
        const response = await fetch(`/api/stations/near?lat=${center.lat.toFixed(6)}&lng=${center.lng.toFixed(6)}&radius=${radius}`);
        const body = await response.json().catch(()=>({}));
        if (state.near !== near) return;
        if (!response.ok || !body.stations) {
            state.near = null;
            render();
            return notify(problem(body, response.status));
        }
        near.found = new Map(body.stations.map((station)=>[
                station.id,
                station.meters
            ]));
        near.loading = false;
        render();
    } catch  {
        if (state.near !== near) return;
        state.near = null;
        render();
        notify('Couldn’t reach the server. Is it running?');
    }
}
function sheetHandle(items) {
    const target = current() ?? state.place;
    const route = target && state.route?.to === target.id ? state.route : null;
    const summary = target ? [
        target.name,
        route ? walkTime(route.duration) : ''
    ].filter(Boolean).join(' · ') : loading ? 'Loading stations…' : state.near ? `${state.near.found ? items.length : '…'} near ${state.near.label}` : `${items.length} refill ${items.length === 1 ? 'station' : 'stations'} nearby`;
    return `<span class="grabber" aria-hidden="true"></span><span class="sheet-summary">${safe(summary)}</span>
    <span class="sr-only">${sheetCollapsed ? 'Show' : 'Hide'} ${target ? 'details' : 'the station list'}</span>`;
}
function sheetInset() {
    const sheet = main.querySelector('.map-layout .sidebar');
    if (!phone.matches || !sheet) return 0;
    return sheetCollapsed ? sheet.querySelector('.sheet-handle').offsetHeight : sheet.offsetHeight;
}
function setSheet(collapsed) {
    sheetCollapsed = collapsed;
    const layout = main.querySelector('.map-layout');
    const handle = layout?.querySelector('.sheet-handle');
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
    return `<div class="map-layout ${sheetCollapsed ? 'sheet-collapsed' : ''}"><section class="sidebar ${selected || state.place ? 'detail' : ''}">
    <button class="sheet-handle" data-action="sheet" aria-expanded="${!sheetCollapsed}">${sheetHandle(items)}</button>
    ${state.place && !selected ? placeDetail(state.place) : selected ? `
      <button class="back" data-action="back-map">${icon('back')}All stations</button>
      <div class="detail-head"><h1>${safe(selected.name)}</h1>
        <button class="icon-button" data-action="favorite" aria-label="${saved ? 'Saved. Remove from saved stations' : 'Save station'}" title="${saved ? 'Saved' : 'Save station'}" aria-pressed="${saved}">${icon('heart', {
        filled: saved
    })}</button></div>
      <div class="detail-meta"><span>${[
        describe(selected),
        distance(selected)
    ].filter(Boolean).join(' · ')}</span>${chip(selected.status)}</div>
      <div class="actions"><button class="primary" data-action="directions">${icon('directions')}Directions</button><button data-modal="report">${icon('flag')}Report status</button></div>
      ${routePanel(selected)}
      <ul class="facts">
        ${hoursFact(selected)}
        ${selected.seasonal ? `<li>${icon('alert')}<span>Seasonal: usually shut off in winter.</span></li>` : ''}
        <li>${icon('user')}<span>${selected.accessible ? 'Wheelchair accessible' : 'Wheelchair access not confirmed'}</span></li>
      </ul>
      <section class="reviews"><h2>Reviews</h2>${reviewsFor(selected)}</section>
    ` : `
      <header class="sidebar-header"><div class="wordmark">${icon('drop', {
        size: 24
    })}<strong>RefillMap</strong></div>
        <p class="muted">Drinking fountains and bottle fillers across Boston</p></header>
      ${state.near ? nearHead(items) : `<div class="section-head"><h2>${heading}</h2>
        <p class="muted">${loading ? 'Loading stations…' : `${items.length} stations, nearest to ${origin.label} first`}</p></div>
      <p class="hint">${state.hidePlaces ? 'Other places are hidden. Turn the gray dots back on in Additional filters.' : 'Zoom in to see other places as gray dots. Know one with a refill station? Select it to suggest it.'}</p>`}
      <div class="list">${loading || state.near && !state.near.found ? skeletonCards() : items.map(stationCard).join('') || `<p class="empty">${state.near ? `No refill stations within ${meters(state.near.radius)}. Try a wider radius.` : 'No stations match these filters.'}</p>`}</div>
    `}
    <small class="credit">Station data © OpenStreetMap contributors</small>
  </section>${mapPanel(items)}</div>`;
}
async function loadStats() {
    statsLoading = true;
    if (state.view === 'stats') render();
    try {
        const response = await fetch('/api/stats');
        const body = await response.json().catch(()=>({}));
        if (!response.ok || !body.neighborhoods) throw new Error(problem(body, response.status));
        state.stats = body;
        statsProblem = '';
    } catch (error) {
        statsProblem = error instanceof TypeError ? 'Couldn’t reach the server. Is it running?' : error.message;
    }
    statsLoading = false;
    if (state.view === 'stats') render();
}
const count = (n)=>n.toLocaleString('en-US');
const plural = (n, word)=>`${count(n)} ${word}${n === 1 ? '' : 's'}`;
const oneDecimal = (n)=>n.toLocaleString('en-US', {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1
    });
const listRow = (name, note, value, unit)=>`<li><span class="list-name">${safe(name)}<small>${safe(note)}</small></span><span class="list-value"><strong>${value}</strong><small>${unit}</small></span></li>`;
const tile = (label, value, note)=>`<div class="metric"><span class="metric-label">${label}</span><strong>${value}</strong><span class="metric-note">${note}</span></div>`;
function neighborhoodChart(data) {
    const ranked = data.neighborhoods.filter((n)=>n.perTenThousand !== null);
    const unranked = data.neighborhoods.filter((n)=>n.perTenThousand === null);
    const top = Math.max(...ranked.map((n)=>n.perTenThousand), 0.01);
    const describeRow = (n)=>`${n.name}: ${oneDecimal(n.perTenThousand)} per 10,000 residents (${plural(n.stations, 'station')}, ${count(n.population)} residents)`;
    const bars = `<div class="chart"><ol class="ranked" aria-label="Refill stations per 10,000 residents, by neighborhood">${ranked.map((n)=>`
      <li class="ranked-row" tabindex="0" aria-label="${safe(describeRow(n))}" data-name="${safe(n.name)}" data-rate="${oneDecimal(n.perTenThousand)}"
        data-stations="${n.stations}" data-population="${n.population}" data-per="${n.residentsPerStation ?? ''}">
        <span class="ranked-name">${safe(n.name)}</span>
        <span class="ranked-track" aria-hidden="true"><i style="width:${n.perTenThousand / top * 100}%"></i></span>
        <span class="ranked-value" aria-hidden="true">${oneDecimal(n.perTenThousand)}</span>
      </li>`).join('')}</ol><div class="chart-tip" role="tooltip" hidden></div></div>`;
    const cell = (n, format = count)=>n === null ? '<span class="muted">–</span>' : format(n);
    const table = `<div class="table-wrap"><table class="data"><caption class="sr-only">Refill stations by neighborhood</caption>
    <thead><tr><th scope="col">Neighborhood</th><th scope="col" class="num">Stations</th><th scope="col" class="num">Residents</th>
      <th scope="col" class="num">Per 10,000</th><th scope="col" class="num">Residents per station</th></tr></thead>
    <tbody>${[
        ...ranked,
        ...unranked
    ].map((n)=>`<tr><th scope="row">${safe(n.name)}</th><td class="num">${n.stations}</td><td class="num">${cell(n.population)}</td>
      <td class="num">${cell(n.perTenThousand, oneDecimal)}</td><td class="num">${cell(n.residentsPerStation)}</td></tr>`).join('')}</tbody></table></div>`;
    const folded = unranked.map((n)=>n.stations ? `${n.name} (${plural(n.stations, 'station')})` : n.name);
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
    const head = (note)=>`<div class="page-head"><h1>Refill access, neighborhood by neighborhood</h1><p class="muted">${note}</p></div>`;
    if (!data) {
        return `<section class="page">${head(statsProblem ? safe(statsProblem) : 'Loading the numbers…')}
      ${statsProblem ? '<div class="actions"><button data-action="retry-stats">Try again</button></div>' : `<div class="metrics">${'<div class="metric skeleton" aria-hidden="true"><span class="bone meta"></span><span class="bone title"></span></div>'.repeat(4)}</div>`}</section>`;
    }
    const { stations, population } = data;
    const ranked = data.neighborhoods.filter((n)=>n.perTenThousand !== null);
    const without = ranked.filter((n)=>n.stations === 0);
    const withoutResidents = without.reduce((sum, n)=>sum + (n.population ?? 0), 0);
    const scarce = [
        ...ranked
    ].sort((a, b)=>a.stations === 0 !== (b.stations === 0) ? a.stations === 0 ? -1 : 1 : a.stations === 0 ? b.population - a.population : b.residentsPerStation - a.residentsPerStation).slice(0, 5);
    const share = (n)=>stations.total ? Math.round(n / stations.total * 100) : 0;
    const meter = (label, n)=>`<div class="meter-row" role="img" aria-label="${label}: ${n} of ${stations.total} stations (${share(n)}%)">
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
        <ol class="ranked-list">${scarce.map((n)=>listRow(n.name, n.stations === 0 ? 'No refill stations' : plural(n.stations, 'station'), count(n.stations === 0 ? n.population : n.residentsPerStation), n.stations === 0 ? 'residents' : 'per station')).join('')}</ol>
      </div>
      <div class="panel">
        <div class="card-head"><h2>Broken reports</h2><p class="muted">Most in the last 30 days.</p></div>
        ${data.brokenReports.length ? `<ol class="ranked-list">${data.brokenReports.map((r)=>listRow(r.name, `Last ${new Date(r.lastReported).toLocaleDateString('en-US', {
            month: 'short',
            day: 'numeric'
        })}`, count(r.reports), r.reports === 1 ? 'report' : 'reports')).join('')}</ol>` : `<div class="empty-state"><span class="empty-icon" aria-hidden="true">${icon('check')}</span>
              <div><strong>None in the last 30 days</strong><p class="muted">Reports sent from a station’s page aren’t saved to the database yet.</p></div></div>`}
      </div>
    </div>
    <p class="fine">Stations are counted in the neighborhood whose boundary they’re in. Station data © OpenStreetMap contributors; neighborhoods and population from Analyze Boston.</p>
  </section>`;
}
function showChartTip(row) {
    const chart = row.closest('.chart');
    const tip = chart?.querySelector('.chart-tip');
    if (!chart || !tip) return;
    const { name = '', rate = '', stations: n = '0', population: people = '0', per = '' } = row.dataset;
    const line = (tag, text)=>{
        const element = document.createElement(tag);
        element.textContent = text;
        return element;
    };
    tip.replaceChildren(line('strong', `${rate} per 10,000 residents`), line('span', name), line('span', `${plural(Number(n), 'station')} · ${count(Number(people))} residents${per ? ` · 1 per ${count(Number(per))}` : ''}`));
    tip.hidden = false;
    const box = chart.getBoundingClientRect();
    const end = row.querySelector('i').getBoundingClientRect();
    const top = row.getBoundingClientRect().top - box.top - tip.offsetHeight - 6;
    tip.style.left = `${Math.min(Math.max(end.right - box.left - tip.offsetWidth / 2, 0), box.width - tip.offsetWidth)}px`;
    tip.style.top = `${top < 0 ? row.getBoundingClientRect().bottom - box.top + 6 : top}px`;
}
const accountRow = (attrs, lead, title, note)=>`<button class="list-row" ${attrs}>${lead}<span><strong>${title}</strong><small>${note}</small></span>${icon('chevron')}</button>`;
function accountView() {
    const user = state.user;
    const since = user ? new Date(user.createdAt).toLocaleDateString('en-US', {
        month: 'long',
        year: 'numeric'
    }) : '';
    const profile = user ? `<div class="profile">
      <span class="avatar" aria-hidden="true">${safe(user.username.slice(0, 1).toUpperCase())}</span>
      <div class="profile-text"><strong>${safe(user.username)}</strong>
        <span class="muted">${safe(user.email)} · Member since ${since}</span>
        ${isStaff() ? `<span class="role-line"><span class="chip role">${user.role === 'admin' ? 'Admin' : 'Moderator'}</span>${state.normalView ? 'Seeing the site as a regular user would; your permissions haven’t changed.' : 'You can see the moderation queue.'}</span>` : ''}</div>
      <div class="actions">${isStaff() ? `<button data-action="toggle-normal-view" aria-pressed="${state.normalView}">${state.normalView ? 'Show admin view' : 'Show normal view'}</button>` : ''}<button data-action="logout">Sign out</button></div>
    </div>` : `<div class="profile">
      <span class="avatar signed-out" aria-hidden="true">${icon('user', {
        size: 24
    })}</span>
      <div class="profile-text"><strong>You’re not signed in</strong><span class="muted">Log in to write reviews, send opening hours and suggest refill stations.</span></div>
      <div class="actions"><button class="primary" data-modal="login">Log in</button><button data-modal="signup">Create account</button></div>
    </div>`;
    const saved = state.saved.size;
    const reviews = state.myReviews;
    const reviewRows = !user ? '' : reviews === null ? '<p class="list-empty">Loading your reviews…</p>' : reviews.length ? reviews.map((review)=>accountRow(`data-station="${review.stationId}"`, icon('drop'), safe(review.stationName ?? 'A station'), `${stars(review.rating)}${new Date(review.createdAt).toLocaleDateString('en-US', {
            month: 'short',
            day: 'numeric'
        })}${review.hoursDays ? ' · sent opening hours' : ''}${review.comment ? ` · “${safe(review.comment)}”` : ''}`)).join('') : '<p class="list-empty">No reviews yet. Open a station on the map to write one.</p>';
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
      ${staffView() ? accountRow('data-action="open-queue"', icon('check'), 'Moderation queue', waiting === undefined ? 'Suggestions waiting for a decision' : waiting ? `${waiting} waiting` : 'Nothing waiting') : ''}
    </div></section>
  </section>`;
}
function savedView() {
    const items = stations.filter((station)=>state.saved.has(station.id));
    return `<section class="page">
    <div class="page-head"><div class="spread"><h1>Saved stations</h1><button data-action="back-map">${icon('map')}Back to the map</button></div>
      <p class="muted">${items.length === 1 ? '1 saved station' : `${items.length} saved stations`}</p></div>
    <div class="columns saved"><div class="list">${items.map((station)=>`<div class="panel">${stationCard(station)}<div class="actions"><button data-remove="${station.id}" aria-label="Remove ${safe(station.name)} from saved stations">${icon('heart', {
            filled: true
        })}Remove</button></div></div>`).join('') || `<p class="empty">${state.user ? 'No saved stations yet. Open a station and select the heart to save it.' : 'Log in to save stations: open one and select the heart.'}</p>`}</div>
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
    const typing = document.activeElement?.id === 'search' ? document.activeElement.selectionStart : null;
    const sliding = document.activeElement?.id === 'radius';
    const views = {
        map: mapView,
        stats: statsView,
        account: accountView,
        saved: savedView
    };
    main.innerHTML = views[state.view]();
    const search = main.querySelector('#search');
    if (search && typing !== null) {
        search.focus({
            preventScroll: true
        });
        search.setSelectionRange(typing, typing);
    }
    if (sliding) main.querySelector('#radius')?.focus({
        preventScroll: true
    });
    updateSearchList();
    main.querySelector('h1')?.setAttribute('tabindex', '-1');
    document.querySelectorAll('nav button').forEach((button)=>{
        if (button.getAttribute('data-view') === (state.view === 'saved' ? 'account' : state.view)) button.setAttribute('aria-current', 'page');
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
    showPins(pinned.map((station)=>({
            id: station.id,
            lat: station.lat,
            lng: station.lng,
            label: `${station.name}, ${station.status ?? 'no reports yet'}`,
            tone: station.status?.toLowerCase() ?? 'unreported',
            icon: station.status ? icon(statusIcons[station.status], {
                size: 14
            }) : ''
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
const KIND_CHOICES = [
    [
        'Bottle filler',
        'Bottle filler',
        'Fills a bottle'
    ],
    [
        'Fountain',
        'Drinking fountain',
        'Drink from the spout'
    ]
];
const kindQuestion = ()=>`<fieldset class="plain"><legend>What type of refill station is it?</legend>
  <div class="kind-options">${KIND_CHOICES.map(([value, label, note])=>`<label class="kind-option"><input type="radio" name="kind" value="${value}" required><span><strong>${label}</strong><small>${note}</small></span></label>`).join('')}</div></fieldset>`;
const options = (values)=>values.map((value)=>`<option>${safe(value)}</option>`).join('');
const input = (name, label, type = 'text', extra = '')=>`<label>${label}<input name="${name}" type="${type}" required ${extra}></label>`;
function modalContent(name) {
    switch(name){
        case 'filters':
            return [
                'Additional filters',
                `<label>Station type<select name="kind">${options([
                    'Water',
                    ...kinds
                ])}</select></label>
        <label>Maximum walk (minutes, 0 for any)<input name="minutes" type="number" min="0" max="120" value="${state.minutes}" required></label>
        <fieldset><legend>Availability</legend><label class="inline"><input type="checkbox" name="accessible" ${state.accessible ? 'checked' : ''}> Wheelchair accessible</label>
        <label class="inline"><input type="checkbox" name="working" ${state.working ? 'checked' : ''}> Working stations only</label></fieldset>
        <fieldset><legend>On the map</legend><label class="inline"><input type="checkbox" name="hide-places" ${state.hidePlaces ? 'checked' : ''}> Hide gray dots (places without a refill station)</label></fieldset>`,
                'Apply filters'
            ];
        case 'report':
            return [
                'Report station status',
                `<p class="muted">${safe(current()?.name ?? '')}</p>
        <fieldset class="plain"><legend>How is this station right now?</legend><div class="status-options">
        ${statuses.map((status)=>`<button type="button" class="status-option" data-status="${status}" aria-pressed="${state.reportStatus === status}">${icon(statusIcons[status], {
                        size: 14
                    })}${status}</button>`).join('')}</div></fieldset>
        <label>Status comment (optional)<textarea name="comment" rows="2" maxlength="500"></textarea></label>`,
                'Submit report'
            ];
        case 'review':
            {
                const station = current();
                const mine = state.details?.reviews.find((review)=>review.username === state.user?.username);
                return [
                    mine ? 'Edit your review' : 'Write a review',
                    `<p class="muted">${safe(station?.name ?? '')}</p>
        <fieldset class="plain"><legend>Your rating</legend><div class="actions stars" aria-label="Rating">
        ${[
                        1,
                        2,
                        3,
                        4,
                        5
                    ].map((rating)=>`<button type="button" class="icon-button${rating <= state.rating ? ' on' : ''}" data-rating="${rating}" aria-label="${rating} out of 5 stars" aria-pressed="${rating === state.rating}">${icon('star', {
                            filled: rating <= state.rating
                        })}</button>`).join('')}</div></fieldset>
        <label>Review (optional)<textarea name="comment" rows="3" maxlength="2000" placeholder="How’s the water? Is it easy to find?">${safe(mine?.comment ?? '')}</textarea></label>
        ${station ? hoursEditor(state.details?.id === station.id ? state.details.hours : []) : ''}`,
                    mine ? 'Update review' : 'Post review'
                ];
            }
        case 'suggest':
            return [
                'Suggest a location',
                `<p class="note">At the spot you picked on the map. A moderator checks each suggestion before it shows on the map.</p>
        ${input('name', 'Location name', 'text', 'maxlength="255" placeholder="e.g. Bottle filler at the Y"')}
        ${kindQuestion()}
        <label>Address (optional)<input name="address" maxlength="255" autocomplete="street-address"></label>
        ${hoursEditor([])}
        <label>Notes (optional)<textarea name="notes" rows="2" maxlength="500" placeholder="Where exactly, anything that helps"></textarea></label>`,
                'Send to moderation'
            ];
        case 'suggest-place':
            return [
                'Suggest a refill station',
                `<p><strong>${safe(state.place?.name ?? '')}</strong>${state.place?.address ? `<br><span class="muted">${safe(state.place.address)}</span>` : ''}</p>
        <p class="note">A moderator checks each suggestion before it shows on the map as a station.</p>
        ${kindQuestion()}
        ${hoursEditor([])}
        <label>Notes (optional)<textarea name="notes" rows="2" maxlength="500" placeholder="e.g. Next to the restrooms"></textarea></label>`,
                'Send suggestion'
            ];
        case 'moderate':
            if (state.queue === null) return [
                'Moderation queue',
                '<p class="muted">Loading suggestions…</p>',
                ''
            ];
            if (queueProblem) return [
                'Moderation queue',
                `<p class="note">${safe(queueProblem)}</p>`,
                ''
            ];
            return [
                'Moderation queue',
                state.queue.map(queueEntry).join('') || '<p class="empty">No suggestions waiting.</p>',
                ''
            ];
        case 'login':
        case 'signup':
            return [
                name === 'login' ? 'Log in to RefillMap' : 'Create your account',
                `<div class="segmented" role="group" aria-label="Log in or sign up"><button type="button" data-modal="login" aria-pressed="${name === 'login'}">Log in</button><button type="button" data-modal="signup" aria-pressed="${name === 'signup'}">Sign up</button></div>
        ${name === 'signup' ? input('username', 'Username', 'text', 'autocomplete="username" minlength="3" maxlength="30" pattern="[A-Za-z0-9_.\\-]{3,30}" title="3–30 letters, numbers, dots, dashes or underscores"') : ''}
        ${name === 'signup' ? input('email', 'Email address', 'email', 'autocomplete="email" maxlength="254"') : input('login', 'Username or email', 'text', 'autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="254"')}
        ${name === 'signup' ? input('password', 'Password (at least 8 characters)', 'password', 'autocomplete="new-password" minlength="8" maxlength="128"') : input('password', 'Password', 'password', 'autocomplete="current-password" maxlength="128"')}
        ${name === 'login' ? '<button type="button" class="link" data-modal="reset">Forgot password?</button>' : ''}`,
                name === 'login' ? 'Log in' : 'Create account'
            ];
        case 'reset':
            return [
                'Reset password',
                `<p class="note">Coming soon: password reset emails aren’t set up yet.</p>${input('email', 'Email address', 'email')}`,
                'Send reset link'
            ];
    }
}
function openModal(name) {
    if (!dialog.open) opener = document.activeElement;
    if (name === 'review') state.rating = state.details?.reviews.find((review)=>review.username === state.user?.username)?.rating ?? 0;
    if (name === 'report') {
        state.rating = 0;
        state.reportStatus = current()?.status ?? 'Working';
    }
    const [title, body, submit] = modalContent(name);
    dialog.innerHTML = `<div class="dialog-head"><h2 id="modal-title">${title}</h2><button type="button" class="close icon-button" data-action="close" aria-label="Close" title="Close">${icon('close')}</button></div>
    <form class="form" data-form="${name}"><p id="form-error" role="alert" hidden></p>${body}${submit ? `<button class="primary" type="submit">${submit}</button>` : ''}</form>`;
    if (name === 'filters') {
        dialog.querySelector('select[name=kind]').value = state.kind;
    }
    if (!dialog.open) dialog.showModal();
}
function clearSearch() {
    Object.assign(state, {
        selected: 0,
        open: false,
        accessible: false,
        working: false,
        kind: 'Water',
        minutes: 0
    });
}
function selectStation(id) {
    if (state.view !== 'map') clearSearch();
    state.place = null;
    placing = false;
    sheetCollapsed = false;
    if (state.selected !== id) state.route = null;
    state.selected = id;
    state.view = 'map';
}
function action(name) {
    switch(name){
        case 'back-map':
            Object.assign(state, {
                view: 'map',
                selected: 0,
                place: null,
                route: null
            });
            resumeAfterSignIn = null;
            break;
        case 'open':
            state.open = !state.open;
            state.selected = 0;
            break;
        case 'zoom-in':
            zoomBy(1);
            return;
        case 'zoom-out':
            zoomBy(-1);
            return;
        case 'locate':
            locateMe();
            return;
        case 'north':
            resetNorth();
            return;
        case 'nearest':
            {
                const done = setBusy(main.querySelector('[data-action="nearest"]'), 'Finding you…');
                startLocation().then((result)=>{
                    done();
                    if (typeof result === 'string') notify(`${LOCATION_PROBLEMS[result]} Showing the nearest to downtown instead.`);
                    const nearest = visibleStations().find((station)=>water(station) && station.status !== 'Broken' && station.status !== 'Closed' && station.open !== false);
                    if (nearest) selectStation(nearest.id);
                    else notify('No water stations match this search.');
                    render();
                    main.querySelector(nearest ? '.back' : '[data-action="nearest"]')?.focus();
                });
                return;
            }
        case 'directions':
            getDirections();
            return;
        case 'sheet':
            if (!afterSheetDrag) setSheet(!sheetCollapsed);
            return;
        case 'end-route':
            state.route = null;
            break;
        case 'close':
            dialog.close();
            return;
        case 'favorite':
            void setFavorite(state.selected, !state.saved.has(state.selected));
            return;
        case 'logout':
            signOut();
            return;
        case 'login-to-suggest':
            resumeAfterSignIn = 'place';
            openModal('login');
            return;
        case 'suggest-location':
            startPlacing();
            return;
        case 'cancel-placing':
            placing = false;
            spot = null;
            break;
        case 'use-spot':
            if (!spot) return notify('Tap the map where the refill station is first.');
            openModal('suggest');
            return;
        case 'open-queue':
            openQueue();
            return;
        case 'write-review':
            if (!state.user) {
                resumeAfterSignIn = 'review';
                openModal('login');
                return;
            }
            openModal('review');
            return;
        case 'retry-stats':
            void loadStats();
            return;
        case 'clear-near':
            state.near = null;
            searchText = '';
            searchFor = null;
            break;
        case 'clear-search-text':
            searchText = '';
            searchFor = null;
            main.querySelector('#search')?.focus();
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
    const replacement = main.querySelector(`[data-action="${name}"]`);
    replacement?.focus({
        preventScroll: true
    });
}
document.addEventListener('click', (event)=>{
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest('button');
    if (!button) return;
    const { view, station, modal, action: actionName, remove, status, rating, approve, reject, statsView: statsMode, hoursMode: shape } = button.dataset;
    if (view) {
        state.view = view;
        state.selected = 0;
        state.place = null;
        render();
        if (view === 'stats') void loadStats();
    } else if (station) {
        selectStation(Number(station));
        render();
        main.querySelector('.back')?.focus();
    } else if (modal) openModal(modal);
    else if (actionName) action(actionName);
    else if (remove) void setFavorite(Number(remove), false);
    else if (status) {
        state.reportStatus = status;
        dialog.querySelectorAll('[data-status]').forEach((option)=>option.setAttribute('aria-pressed', String(option === button)));
    } else if (rating) {
        state.rating = Number(rating);
        dialog.querySelectorAll('[data-rating]').forEach((star)=>{
            const value = Number(star.dataset.rating);
            star.innerHTML = icon('star', {
                filled: value <= state.rating
            });
            star.classList.toggle('on', value <= state.rating);
            star.setAttribute('aria-pressed', String(value === state.rating));
        });
    } else if (approve || reject) {
        decide(Number(approve || reject), approve ? 'approve' : 'reject', button);
    } else if (shape) {
        setHoursMode(shape);
    } else if (statsMode) {
        statsTable = statsMode === 'table';
        render();
        main.querySelector(`[data-stats-view="${statsMode}"]`)?.focus();
    }
});
dialog.addEventListener('change', (event)=>{
    const select = event.target;
    if (!select.name?.startsWith('kind-')) return;
    const open = select.value === 'open';
    const row = select.closest('.hours-row');
    row?.classList.toggle('open', open);
    for (const time of row?.querySelectorAll('input[type=time]') ?? [])time.hidden = !open;
    if (open) row?.querySelector('input[type=time]')?.focus();
});
dialog.addEventListener('close', ()=>{
    if (opener?.isConnected) opener.focus();
    else main.querySelector('h1')?.focus();
    opener = null;
});
dialog.addEventListener('submit', (event)=>{
    event.preventDefault();
    const form = event.target;
    const data = new FormData(form);
    const value = (key)=>String(data.get(key) ?? '').trim();
    switch(form.dataset.form){
        case 'filters':
            Object.assign(state, {
                view: 'map',
                kind: value('kind'),
                minutes: Number(value('minutes')),
                accessible: data.has('accessible'),
                working: data.has('working'),
                hidePlaces: data.has('hide-places'),
                selected: 0
            });
            if (state.hidePlaces) localStorage.setItem(HIDE_PLACES_KEY, '1');
            else localStorage.removeItem(HIDE_PLACES_KEY);
            break;
        case 'report':
            {
                const station = current();
                if (!station) return;
                station.status = state.reportStatus;
                state.reports.unshift({
                    name: station.name,
                    status: state.reportStatus,
                    comment: value('comment')
                });
                if (state.reportStatus === 'Broken') station.brokenReports++;
                notify('Report added to this demo session.');
                break;
            }
        case 'suggest':
            suggestSpot(form);
            return;
        case 'review':
            sendReview(form);
            return;
        case 'login':
        case 'signup':
            signIn(form, form.dataset.form);
            return;
        case 'suggest-place':
            suggestPlace(form);
            return;
        case 'reset':
            notify('Password reset isn’t linked yet.');
            break;
    }
    render();
    dialog.close();
});
main.addEventListener('input', (event)=>{
    const target = event.target;
    if (target.id === 'search') onSearchInput(target.value);
    else if (target.id === 'radius') onRadiusInput(target);
});
main.addEventListener('change', (event)=>{
    const target = event.target;
    if (target.id === 'radius' && state.near) void searchNear(state.near, Number(target.value));
});
main.addEventListener('focusin', (event)=>{
    if (event.target.id !== 'search') return;
    searchOpen = true;
    updateSearchList();
});
main.addEventListener('focusout', (event)=>{
    if (event.target.id !== 'search') return;
    window.setTimeout(()=>{
        if (document.activeElement?.id === 'search') return;
        searchOpen = false;
        updateSearchList();
    }, 150);
});
main.addEventListener('keydown', (event)=>{
    if (event.target.id !== 'search') return;
    const count = searchChoices().length;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        searchOpen = true;
        if (count) searchActive = event.key === 'ArrowDown' ? Math.min(searchActive + 1, count - 1) : Math.max(searchActive - 1, 0);
        updateSearchList();
        main.querySelector(`#search-option-${searchActive}`)?.scrollIntoView({
            block: 'nearest'
        });
    } else if (event.key === 'Enter') {
        event.preventDefault();
        if (count) void chooseSearch(Math.max(searchActive, 0));
    } else if (event.key === 'Escape' && searchOpen) {
        searchOpen = false;
        updateSearchList();
    }
});
main.addEventListener('pointerover', (event)=>{
    const row = event.target.closest('.ranked-row');
    if (row) showChartTip(row);
});
main.addEventListener('focusin', (event)=>{
    const row = event.target.closest('.ranked-row');
    if (row) showChartTip(row);
});
for (const type of [
    'pointerout',
    'focusout'
]){
    main.addEventListener(type, (event)=>{
        const row = event.target.closest('.ranked-row');
        if (row && !row.contains(event.relatedTarget)) main.querySelector('.chart-tip')?.setAttribute('hidden', '');
    });
}
main.addEventListener('mousedown', (event)=>{
    if (event.target.closest('[data-choice]')) event.preventDefault();
});
main.addEventListener('click', (event)=>{
    const choice = event.target.closest('[data-choice]');
    if (choice) void chooseSearch(Number(choice.dataset.choice));
});
const sheetParts = ()=>{
    const layout = main.querySelector('.map-layout');
    const sheet = layout?.querySelector('.sidebar');
    const handle = sheet?.querySelector('.sheet-handle');
    return layout && sheet && handle ? {
        layout,
        sheet,
        travel: sheet.offsetHeight - handle.offsetHeight
    } : null;
};
main.addEventListener('pointerdown', (event)=>{
    const handle = event.target.closest('.sheet-handle');
    const parts = sheetParts();
    if (!handle || !parts || !phone.matches || event.button !== 0) return;
    sheetDrag = {
        y: event.clientY,
        from: sheetCollapsed ? parts.travel : 0,
        moved: false
    };
    handle.setPointerCapture(event.pointerId);
});
main.addEventListener('pointermove', (event)=>{
    const parts = sheetParts();
    if (!sheetDrag || !parts) return;
    const dy = event.clientY - sheetDrag.y;
    if (!sheetDrag.moved && Math.abs(dy) < 6) return;
    sheetDrag.moved = true;
    const offset = Math.min(Math.max(sheetDrag.from + dy, 0), parts.travel);
    parts.layout.classList.add('sheet-dragging');
    parts.sheet.style.transform = `translateY(${offset}px)`;
    parts.layout.style.setProperty('--sheet-visible', `${parts.sheet.offsetHeight - offset}px`);
});
const endSheetDrag = (event)=>{
    const drag = sheetDrag;
    const parts = sheetParts();
    sheetDrag = null;
    if (!drag?.moved || !parts) return;
    parts.layout.classList.remove('sheet-dragging');
    parts.sheet.style.transform = '';
    parts.layout.style.removeProperty('--sheet-visible');
    const dy = event.type === 'pointercancel' ? 0 : event.clientY - drag.y;
    setSheet(Math.abs(dy) > 40 ? dy > 0 : drag.from + dy > parts.travel / 2);
    afterSheetDrag = true;
    setTimeout(()=>{
        afterSheetDrag = false;
    });
};
main.addEventListener('pointerup', endSheetDrag);
main.addEventListener('pointercancel', endSheetDrag);
phone.addEventListener('change', ()=>setBottomInset(sheetInset(), false));
onViewChange(loadPlaces);
onPlaceClick(selectPlace);
onCameraChange(syncMapControls);
navigator.permissions?.query({
    name: 'geolocation'
}).then(async (permission)=>{
    if (permission.state !== 'granted') return;
    const fix = await startLocation();
    const untouched = state.view === 'map' && !state.selected && !state.place && !state.near && !placing && !mapMovedByHand();
    if (typeof fix !== 'string' && inBoston(fix) && untouched) flyToUser(fix.lat, fix.lng);
}).catch(()=>{});
render();
loadStations();
loadUser();
