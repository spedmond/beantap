import { stations as sampleStations, neighborhoods } from './demo-data.js';
import { camera, fitRoute, flyToUser, focusOn, mapCenter, mountMap, onCameraChange, onPlaceClick, onViewChange, PLACES_MIN_ZOOM, resetNorth, setBottomInset, showPins, showPlaces, showRoute, showUserHeading, showUserLocation, zoomBy } from './map.js';
import { icon } from './icons.js';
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
    mode: 'Walk',
    routeSearch: false,
    transit: '',
    user: null,
    normalView: localStorage.getItem(NORMAL_VIEW_KEY) === '1',
    rating: 0,
    reportStatus: 'Working',
    saved: new Set(),
    reports: [],
    reviews: [],
    queue: null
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
        showPlaces(places, state.place?.id ?? 0);
    } catch  {}
}
function selectPlace(id) {
    const place = places.find((item)=>item.id === id);
    if (!place) return;
    Object.assign(state, {
        view: 'map',
        selected: 0,
        place,
        route: state.route?.to === id ? state.route : null
    });
    if (placing) return;
    resumeAfterSignIn = null;
    sheetCollapsed = false;
    render();
    main.querySelector('.back')?.focus();
}
async function suggestPlace(form) {
    const place = state.place;
    if (!place) return;
    const error = form.querySelector('#form-error');
    const done = setBusy(form.querySelector('button[type=submit]'), 'Sending…');
    try {
        const response = await fetch(`/api/places/${place.id}/suggestions`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json'
            },
            body: JSON.stringify({
                notes: String(new FormData(form).get('notes') ?? '').trim()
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
    sheetCollapsed = true;
    render();
    const here = userPosition && inBoston(userPosition) ? userPosition : mapCenter();
    flyToUser(here.lat, here.lng);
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
    try {
        const response = await fetch('/api/submissions');
        const body = await response.json().catch(()=>({}));
        state.queue = body.submissions ?? [];
        queueProblem = response.ok ? '' : problem(body, response.status);
    } catch  {
        state.queue = [];
        queueProblem = 'Couldn’t reach the server. Is it running?';
    }
    if (dialog.open && dialog.querySelector('[data-form="moderate"]')) openModal('moderate');
}
function queueEntry(item) {
    const place = item.place;
    const when = new Date(item.submittedAt).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric'
    });
    const type = place?.kind ?? 'Bottle filler';
    return `<div class="panel queue-item">
    <h3>${safe(place?.name ?? 'A place that’s no longer listed')}</h3>
    <p class="muted">${place?.isNew ? 'New spot' : 'Place on the map'} · suggested by ${safe(item.submitter)} · ${when}</p>
    ${place?.address ? `<p>${safe(place.address)}</p>` : ''}
    ${item.notes ? `<p>“${safe(item.notes)}”</p>` : ''}
    <a class="link-out" href="https://www.google.com/maps/search/?api=1&amp;query=${item.lat},${item.lng}" target="_blank" rel="noopener">Check the spot on Google Maps</a>
    ${place ? `<label>Approve as<select data-kind-for="${item.id}">${kinds.map((kind)=>`<option${kind === type ? ' selected' : ''}>${kind}</option>`).join('')}</select></label>` : ''}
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
        if (state.view === 'account') render();
    } catch  {}
}
function problem(body, status) {
    const fields = Object.values(body.fields ?? {}).flat();
    if (fields.length) return fields.join(' ');
    if (body.error) return body.error;
    return status === 429 ? 'Too many attempts. Try again later.' : 'Something went wrong. Try again.';
}
async function signIn(form, mode) {
    const data = new FormData(form);
    const email = String(data.get('email') ?? '').trim();
    const password = String(data.get('password') ?? '');
    const body = mode === 'signup' ? {
        username: String(data.get('username') ?? '').trim(),
        email,
        password
    } : {
        email,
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
        if (resumeAfterSignIn === 'place' && state.place && !state.place.suggested) openModal('suggest-place');
        else if (resumeAfterSignIn === 'spot') startPlacing();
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
const distance = (station)=>`${station.miles} mi · ${Math.max(1, Math.round(station.miles * 20))} min walk`;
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
    return stations.filter((station)=>(state.kind === 'All' || (state.kind === 'Water' ? water(station) : state.kind === station.kind)) && (!state.open || station.open !== false) && (!state.accessible || station.accessible) && (!state.working || station.status === 'Working') && (!state.minutes || station.miles * (state.mode === 'Walk' ? 20 : 5) <= state.minutes)).sort((a, b)=>a.miles - b.miles);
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
        state.working
    ].filter(Boolean).length;
    return `<section class="map ${placing ? 'placing' : ''}" aria-label="Map of Boston">
    <div class="map-canvas"></div>
    ${placing ? `<div class="placing-pin" aria-hidden="true">${PIN}</div>` : `<div class="map-tools">
      <button data-action="open" aria-pressed="${state.open}">${icon('clock')}Open now</button>
      <button data-modal="filters" class="${filtersOn ? 'on' : ''}" aria-label="Filters${filtersOn ? `, ${filtersOn} on` : ''}">${icon('filters')}Filters${filtersOn ? `<span class="count" aria-hidden="true">${filtersOn}</span>` : ''}</button>
      <button data-modal="route">${icon('route')}Plan route</button>
      <button data-modal="transit">${icon('transit')}Near MBTA</button>
      ${state.routeSearch || state.transit ? `<button data-action="clear-search">${icon('close')}Clear search</button>` : ''}
    </div>`}
    <div class="map-controls">
      <button class="round" data-action="locate" aria-label="${LOCATE_LABELS[locationStatus]}" title="${LOCATE_LABELS[locationStatus]}">${locateIcon()}</button>
      <button class="round" data-action="north" aria-label="Turn the map north-up" title="Turn the map north-up">${icon('north')}</button>
      <div class="zooms">
        <button data-action="zoom-in" aria-label="Zoom in" title="Zoom in">${icon('zoomIn')}</button>
        <button data-action="zoom-out" aria-label="Zoom out" title="Zoom out">${icon('zoomOut')}</button>
      </div>
    </div>
    ${placing ? `<div class="placing-bar" role="group" aria-label="Choose the spot">
      <p><strong>Move the map so the pin is on the refill station.</strong></p>
      <div class="actions"><button data-action="cancel-placing">Cancel</button><button class="primary" data-action="use-spot">${icon('check')}Use this spot</button></div>
    </div>` : `<div class="map-bottom"><button data-action="suggest-location">${icon('plus')}Suggest a location</button><button class="primary" data-action="nearest">${icon('drop')}Nearest water</button></div>`}
  </section>`;
}
function reviewsFor(station) {
    const reviews = state.reviews.filter((review)=>review.name === station.name);
    return reviews.length ? reviews.map((review)=>`<div class="review">${stars(review.rating)}<p>${safe(review.comment)}</p></div>`).join('') : '<p class="muted">No reviews yet.</p>';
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
function sheetHandle(items) {
    const target = current() ?? state.place;
    const route = target && state.route?.to === target.id ? state.route : null;
    const summary = target ? [
        target.name,
        route ? walkTime(route.duration) : ''
    ].filter(Boolean).join(' · ') : loading ? 'Loading stations…' : `${items.length} refill ${items.length === 1 ? 'station' : 'stations'} nearby`;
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
    const openNow = selected?.open === undefined ? '' : selected.open ? 'Open now' : 'Closed now';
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
        <li>${icon('clock')}<span>${openNow ? `${openNow}. ` : ''}Opening hours aren’t listed in OpenStreetMap.</span></li>
        ${selected.seasonal ? `<li>${icon('alert')}<span>Seasonal: usually shut off in winter.</span></li>` : ''}
        <li>${icon('user')}<span>${selected.accessible ? 'Wheelchair accessible' : 'Wheelchair access not confirmed'}</span></li>
      </ul>
      <section class="reviews"><h2>Reviews</h2>${reviewsFor(selected)}</section>
    ` : `
      <header class="sidebar-header"><div class="wordmark">${icon('drop', {
        size: 24
    })}<strong>RefillMap</strong></div>
        <p class="muted">Drinking fountains and bottle fillers across Boston</p></header>
      <div class="section-head"><h2>${heading}</h2>
        <p class="muted">${loading ? 'Loading stations…' : `${items.length} stations, nearest to ${origin.label} first`}</p></div>
      <p class="hint">Zoom in to see other places as gray dots. Know one with a refill station? Select it to suggest it.</p>
      <div class="list">${loading ? skeletonCards() : items.map(stationCard).join('') || '<p class="empty">No stations match these filters.</p>'}</div>
    `}
    <small class="credit">Station data © OpenStreetMap contributors</small>
  </section>${mapPanel(items)}</div>`;
}
function statsView() {
    const waters = sampleStations.filter((station)=>station.kind === 'Bottle filler' || station.kind === 'Fountain');
    const population = neighborhoods.reduce((total, n)=>total + n.population, 0);
    const ranked = neighborhoods.map((n)=>({
            name: n.name,
            rate: waters.filter((station)=>station.neighborhood === n.name).length * 10000 / n.population
        })).sort((a, b)=>b.rate - a.rate);
    const broken = [
        ...waters
    ].sort((a, b)=>b.brokenReports - a.brokenReports).slice(0, 5);
    return `<section class="page">
    <div class="page-head"><h1>Refill access, neighborhood by neighborhood</h1>
      <p class="muted">Sample data: these figures don’t come from the station database yet.</p></div>
    <div class="metrics"><div class="metric"><strong>${waters.length}</strong>Refill stations</div><div class="metric"><strong>${neighborhoods.length}</strong>Boston neighborhoods</div><div class="metric"><strong>${(waters.length * 10000 / population).toFixed(2)}</strong>Stations per 10,000 residents</div></div>
    <div class="panel"><h2>Refill stations per 10,000 residents</h2><div class="rows">${ranked.map((n)=>`<div class="bar-row"><span>${n.name}</span><span class="bar" aria-hidden="true"><i style="width:${n.rate / ranked[0].rate * 100}%"></i></span><strong>${n.rate.toFixed(2)}</strong></div>`).join('')}</div></div>
    <div class="panel"><h2>Most broken reports in the last 30 days</h2><div class="rows">${broken.map((station)=>`<p class="spread"><span>${station.name}</span><strong>${station.brokenReports} reports</strong></p>`).join('')}</div></div></section>`;
}
function accountView() {
    return `<section class="page">
    <div class="page-head"><h1>Account</h1><p class="muted">Your reports, reviews and saved stations in one place.</p></div>
    <div class="columns"><div class="panel tinted">${state.user ? `<h2>Welcome, ${safe(state.user.username)}</h2><p>${safe(state.user.email)}</p>
        <p class="muted">Member since ${new Date(state.user.createdAt).toLocaleDateString('en-US', {
        month: 'long',
        year: 'numeric'
    })}</p>
        ${isStaff() ? `<p><span class="chip role">${state.user.role === 'admin' ? 'Admin' : 'Moderator'}</span> ${state.normalView ? 'You’re seeing the site as a regular user would. Your permissions haven’t changed.' : 'You can see admin tools, like the moderation queue.'}</p>` : ''}
        <div class="actions">${isStaff() ? `<button data-action="toggle-normal-view" aria-pressed="${state.normalView}">${state.normalView ? 'Show admin view' : 'Show normal view'}</button>` : ''}<button data-action="logout">Sign out</button></div>` : '<h2>Welcome</h2><p class="muted">Log in to suggest places that offer refills.</p><div class="actions"><button class="primary" data-modal="login">Log in</button><button data-modal="signup">Create account</button></div>'}</div>
    <div class="stack"><div class="panel"><h2>My reports</h2>${state.reports.map((report)=>`<p>${safe(report.name)} ${chip(report.status)}<br>${safe(report.comment)}</p>`).join('') || '<p class="muted">Nothing yet. Reports aren’t saved between visits yet.</p>'}</div>
    <div class="panel"><h2>My reviews</h2>${state.reviews.map((review)=>`<p>${safe(review.name)} ${stars(review.rating)}<br>${safe(review.comment)}</p>`).join('') || '<p class="muted">Nothing yet. Reviews aren’t saved between visits yet.</p>'}</div>
    <div class="panel"><h2>Saved stations</h2><div class="actions"><button data-view="saved">${icon('heart')}View saved stations</button></div></div>
    <div class="panel"><h2>Location submissions</h2><div class="actions"><button data-action="suggest-location">${icon('plus')}Suggest a location</button>${staffView() ? '<button data-action="open-queue">Moderation queue</button>' : ''}</div></div></div></div></section>`;
}
function savedView() {
    const items = stations.filter((station)=>state.saved.has(station.id));
    return `<section class="page">
    <div class="page-head"><div class="spread"><h1>Saved stations</h1><button data-action="back-map">${icon('map')}Back to the map</button></div>
      <p class="muted">${items.length === 1 ? '1 saved station' : `${items.length} saved stations`}</p></div>
    <div class="columns saved"><div class="list">${items.map((station)=>`<div class="panel">${stationCard(station)}<div class="actions"><button data-remove="${station.id}" aria-label="Remove ${safe(station.name)} from saved stations">${icon('heart', {
            filled: true
        })}Remove</button></div></div>`).join('') || '<p class="empty">No saved stations yet. Open a station and select the heart to save it.</p>'}</div>
    ${mapPanel(items)}</div></section>`;
}
function render() {
    if (state.view !== 'map') placing = false;
    const views = {
        map: mapView,
        stats: statsView,
        account: accountView,
        saved: savedView
    };
    main.innerHTML = views[state.view]();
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
    showPlaces(places, state.place?.id ?? 0);
    drawRoute();
    syncMapControls();
    const selected = current();
    if (selected && selected.id !== focused) focusOn(selected.lat, selected.lng);
    focused = selected?.id ?? 0;
}
const options = (values)=>values.map((value)=>`<option>${safe(value)}</option>`).join('');
const input = (name, label, type = 'text', extra = '')=>`<label>${label}<input name="${name}" type="${type}" required ${extra}></label>`;
function modalContent(name) {
    switch(name){
        case 'filters':
            return [
                'Filters',
                `<label>Station type<select name="kind">${options([
                    'Water',
                    ...kinds
                ])}</select></label>
        <label>Travel mode<select name="mode">${options([
                    'Walk',
                    'Bike'
                ])}</select></label>
        <label>Maximum travel time (minutes, 0 for any)<input name="minutes" type="number" min="0" max="120" value="${state.minutes}" required></label>
        <fieldset><legend>Availability</legend><label class="inline"><input type="checkbox" name="accessible" ${state.accessible ? 'checked' : ''}> Wheelchair accessible</label>
        <label class="inline"><input type="checkbox" name="working" ${state.working ? 'checked' : ''}> Working stations only</label></fieldset>`,
                'Apply filters'
            ];
        case 'route':
            return [
                'Plan a walking route',
                `<p class="note">Coming soon: route planning doesn’t search yet.</p>
        <label>Start<input name="start" required value="Snell Library"></label>
        <label>Destination<input name="end" required value="South Station"></label>
        <label>Search distance from route (meters)<input name="radius" type="number" min="1" value="200" required></label>`,
                'Preview route'
            ];
        case 'transit':
            return [
                'Find essentials near MBTA',
                `<label>Transit stop<select name="stop">${options([
                    'Ruggles',
                    'Park Street',
                    'South Station'
                ])}</select></label>
        <p class="note">Coming soon: this will list refill stations within 200 m of the stop.</p>`,
                'Show stations'
            ];
        case 'report':
            return [
                'Report station status',
                `<p class="muted">${safe(current()?.name ?? '')}</p>
        <fieldset><legend>How is this station right now?</legend><div class="actions">
        ${statuses.map((status)=>`<button type="button" class="status-option" data-status="${status}" aria-pressed="${state.reportStatus === status}">${icon(statusIcons[status], {
                        size: 14
                    })}${status}</button>`).join('')}</div></fieldset>
        <label>Status comment (optional)<textarea name="comment" rows="2" maxlength="500"></textarea></label>
        <fieldset><legend>Leave a review (optional)</legend><div class="actions stars" aria-label="Rating">
        ${[
                    1,
                    2,
                    3,
                    4,
                    5
                ].map((rating)=>`<button type="button" class="icon-button" data-rating="${rating}" aria-label="${rating} out of 5 stars" aria-pressed="false">${icon('star')}</button>`).join('')}</div>
        <label>Review comment<textarea name="review" rows="2" maxlength="500"></textarea></label></fieldset>`,
                'Submit report'
            ];
        case 'suggest':
            return [
                'Suggest a location',
                `<p class="note">At the pin you placed. A moderator checks each suggestion before it shows on the map.</p>
        ${input('name', 'Location name', 'text', 'maxlength="255" placeholder="e.g. Bottle filler at the Y"')}<label>Type<select name="kind">${options(kinds)}</select></label>
        <label>Address (optional)<input name="address" maxlength="255" autocomplete="street-address"></label>
        <label>Notes (optional)<textarea name="notes" rows="3" maxlength="500" placeholder="Where exactly, when it’s open, anything that helps"></textarea></label>`,
                'Send to moderation'
            ];
        case 'suggest-place':
            return [
                'Suggest a refill station',
                `<p><strong>${safe(state.place?.name ?? '')}</strong>${state.place?.address ? `<br><span class="muted">${safe(state.place.address)}</span>` : ''}</p>
        <p class="note">A moderator checks each suggestion before it shows on the map as a station.</p>
        <label>What’s there? (optional)<textarea name="notes" rows="3" maxlength="500" placeholder="e.g. Bottle filler next to the restrooms"></textarea></label>`,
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
        ${input('email', 'Email address', 'email', 'autocomplete="email" maxlength="254"')}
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
    if (name === 'report') {
        state.rating = 0;
        state.reportStatus = current()?.status ?? 'Working';
    }
    const [title, body, submit] = modalContent(name);
    dialog.innerHTML = `<div class="dialog-head"><h2 id="modal-title">${title}</h2><button type="button" class="close icon-button" data-action="close" aria-label="Close" title="Close">${icon('close')}</button></div>
    <form class="form" data-form="${name}"><p id="form-error" role="alert" hidden></p>${body}${submit ? `<button class="primary" type="submit">${submit}</button>` : ''}</form>`;
    if (name === 'filters') {
        dialog.querySelector('select[name=kind]').value = state.kind;
        dialog.querySelector('select[name=mode]').value = state.mode;
    }
    if (!dialog.open) dialog.showModal();
}
function clearSearch() {
    Object.assign(state, {
        routeSearch: false,
        transit: '',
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
        case 'clear-search':
            clearSearch();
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
            if (state.saved.has(state.selected)) state.saved.delete(state.selected);
            else state.saved.add(state.selected);
            break;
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
            {
                const at = mapCenter();
                if (!inBoston(at)) return notify('Move the pin into Boston: RefillMap covers the city.');
                spot = at;
                openModal('suggest');
                return;
            }
        case 'open-queue':
            openQueue();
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
    const { view, station, modal, action: actionName, remove, status, rating, approve, reject } = button.dataset;
    if (view) {
        state.view = view;
        state.selected = 0;
        state.place = null;
        render();
    } else if (station) {
        selectStation(Number(station));
        render();
        main.querySelector('.back')?.focus();
    } else if (modal) openModal(modal);
    else if (actionName) action(actionName);
    else if (remove) {
        state.saved.delete(Number(remove));
        render();
    } else if (status) {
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
    }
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
                mode: value('mode'),
                minutes: Number(value('minutes')),
                accessible: data.has('accessible'),
                working: data.has('working'),
                selected: 0,
                routeSearch: false,
                transit: ''
            });
            break;
        case 'route':
            notify('Route planning isn’t linked to real data yet.');
            break;
        case 'transit':
            notify('MBTA search isn’t linked to real data yet.');
            break;
        case 'report':
            {
                const station = current();
                if (!station) return;
                if (value('review') && !state.rating) {
                    const error = dialog.querySelector('#form-error');
                    error.textContent = 'Choose a star rating for your review.';
                    error.hidden = false;
                    dialog.querySelector('[data-rating]')?.focus();
                    return;
                }
                station.status = state.reportStatus;
                state.reports.unshift({
                    name: station.name,
                    status: state.reportStatus,
                    comment: value('comment')
                });
                if (state.reportStatus === 'Broken') station.brokenReports++;
                if (state.rating) state.reviews.unshift({
                    name: station.name,
                    rating: state.rating,
                    comment: value('review')
                });
                notify('Report added to this demo session.');
                break;
            }
        case 'suggest':
            suggestSpot(form);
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
}).then((permission)=>{
    if (permission.state === 'granted') void startLocation();
}).catch(()=>{});
render();
loadStations();
loadUser();
