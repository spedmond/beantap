import { stations as sampleStations, neighborhoods } from './demo-data.js';
import { focusOn, mountMap, showPins, zoomBy } from './map.js';
const main = document.querySelector('#main');
const dialog = document.querySelector('#dialog');
const notice = document.querySelector('#notice');
const statusIcons = {
    Working: '✓',
    Broken: '×',
    Closed: '−',
    Dirty: '◇'
};
const kinds = [
    'Bottle filler',
    'Fountain',
    'Restroom',
    'Bike repair',
    'AED'
];
const statuses = Object.keys(statusIcons);
const water = (station)=>station.kind === 'Bottle filler' || station.kind === 'Fountain';
const state = {
    view: 'map',
    selected: 0,
    open: false,
    bottle: false,
    accessible: false,
    working: false,
    kind: 'Water',
    minutes: 0,
    mode: 'Walk',
    route: false,
    transit: '',
    user: null,
    rating: 0,
    reportStatus: 'Working',
    saved: new Set(),
    reports: [],
    reviews: [],
    submissions: []
};
let timer;
let opener = null;
let stations = [];
let loading = true;
let pinned = [];
let focused = 0;
const origin = {
    lat: 42.355,
    lng: -71.0656,
    label: 'downtown Boston'
};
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
    const submit = form.querySelector('button[type=submit]');
    submit.disabled = true;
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
    } catch  {
        error.textContent = 'Couldn’t reach the server. Is it running?';
        error.hidden = false;
    } finally{
        submit.disabled = false;
    }
}
async function signOut() {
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
        notify('Couldn’t sign out. Try again.');
    }
}
function locate() {
    if (origin.label === 'you' || !navigator.geolocation) return Promise.resolve();
    return new Promise((resolve)=>navigator.geolocation.getCurrentPosition((position)=>{
            Object.assign(origin, {
                lat: position.coords.latitude,
                lng: position.coords.longitude,
                label: 'you'
            });
            measure();
            resolve();
        }, ()=>{
            notify('Location unavailable, so distances are from downtown Boston.');
            resolve();
        }, {
            timeout: 8000,
            maximumAge: 60000
        }));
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
    return `<span class="chip ${status.toLowerCase()}">${statusIcons[status]} ${status}</span>`;
}
function describe(station) {
    return [
        station.neighborhood,
        station.kind,
        station.seasonal ? 'Seasonal' : ''
    ].filter(Boolean).join(' · ');
}
function current() {
    return stations.find((station)=>station.id === state.selected);
}
function visibleStations() {
    return stations.filter((station)=>(state.kind === 'All' || (state.kind === 'Water' ? water(station) : state.kind === station.kind)) && (!state.bottle || station.kind === 'Bottle filler') && (!state.open || station.open !== false) && (!state.accessible || station.accessible) && (!state.working || station.status === 'Working') && (!state.minutes || station.miles * (state.mode === 'Walk' ? 20 : 5) <= state.minutes)).sort((a, b)=>a.miles - b.miles);
}
function stationCard(station) {
    return `<button class="station ${state.selected === station.id ? 'active' : ''}" data-station="${station.id}">
    <strong>${safe(station.name)}</strong><small>${describe(station)}<br>${station.miles} mi · ${Math.round(station.miles * 20)} min walk</small>
    <span class="spread">${chip(station.status)} <span class="rating">${station.rating ? '★ ' + station.rating.toFixed(1) : ''}</span></span>
  </button>`;
}
function mapPanel(items) {
    pinned = items;
    return `<section class="map" aria-label="Map of Boston">
    <div class="map-canvas"></div>
    <div class="map-tools">
      <button data-action="bottle" aria-pressed="${state.bottle}">Bottle filler</button>
      <button data-action="open" aria-pressed="${state.open}">Open now</button>
      <button data-modal="filters">Filters</button>
      <button data-modal="route">Plan route</button>
      <button data-modal="transit">Near MBTA</button>
      ${state.route || state.transit ? '<button data-action="clear-search">Clear search</button>' : ''}
    </div>
    <div class="zooms"><button data-action="zoom-in" aria-label="Zoom in">+</button><button data-action="zoom-out" aria-label="Zoom out">−</button></div>
    <div class="map-bottom"><button data-modal="suggest">＋ Suggest a location</button><button data-action="nearest">⌖ Nearest water</button></div>
  </section>`;
}
function reviewsFor(station) {
    const reviews = state.reviews.filter((review)=>review.name === station.name);
    return reviews.length ? reviews.map((review)=>`<div class="review"><span class="rating" aria-label="${review.rating} out of 5 stars">${'★'.repeat(review.rating)}</span><p>${safe(review.comment)}</p></div>`).join('') : '<p class="muted">No reviews yet.</p>';
}
function mapView() {
    const selected = current();
    const items = visibleStations();
    const heading = 'Nearby refill stations';
    const openNow = selected?.open === undefined ? '' : selected.open ? 'Open now' : 'Closed now';
    return `<div class="map-layout"><section class="sidebar ${selected ? 'detail' : ''}">
    ${selected ? `
      <button class="back" data-action="back-map">← Back to map</button>
      <div class="spread"><h1>${safe(selected.name)}</h1><button data-action="favorite" aria-label="Save station" aria-pressed="${state.saved.has(selected.id)}">${state.saved.has(selected.id) ? '♥' : '♡'}</button></div>
      <p class="muted">${describe(selected)}</p>
      <div class="spread"><span>${[
        openNow,
        selected.accessible ? 'Wheelchair accessible' : 'Accessibility unconfirmed'
    ].filter(Boolean).join(' · ')}</span>${chip(selected.status)}</div>
      <ul class="hours"><li>${selected.seasonal ? 'Seasonal: usually shut off in winter. ' : ''}Opening hours aren’t listed in OpenStreetMap.</li></ul>
      <div class="actions"><button class="primary" data-action="directions">Directions</button><button data-modal="report">Report status</button></div>
      <h2 style="margin-top:24px">Reviews</h2>${reviewsFor(selected)}
    ` : `
      <header><h1>RefillMap</h1><p class="muted">Boston, Massachusetts</p></header>
      <h2>${heading}</h2><p class="muted">${loading ? 'Loading stations…' : `${items.length} stations · sorted by distance from ${origin.label}`}</p>
      ${items.map(stationCard).join('') || (loading ? '' : '<p>No locations match these filters.</p>')}
    `}
    <small>Station data © OpenStreetMap contributors</small>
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
    return `<section class="page"><h1>Refill access, neighborhood by neighborhood</h1><p class="muted">Boston · Sample data</p>
    <div class="metrics"><div class="metric"><strong>${waters.length}</strong>Refill stations</div><div class="metric"><strong>${neighborhoods.length}</strong>Boston neighborhoods</div><div class="metric"><strong>${(waters.length * 10000 / population).toFixed(2)}</strong>Stations per 10,000 residents</div></div>
    <div class="panel"><h2>Refill stations per 10,000 residents</h2>${ranked.map((n)=>`<div class="bar-row"><span>${n.name}</span><span class="bar" aria-hidden="true"><i style="width:${n.rate / ranked[0].rate * 100}%"></i></span><strong>${n.rate.toFixed(2)}</strong></div>`).join('')}</div>
    <div class="panel"><h2>Most broken reports in 30 days</h2>${broken.map((station)=>`<p class="spread"><span>${station.name}</span><strong>${station.brokenReports} reports</strong></p>`).join('')}</div></section>`;
}
function accountView() {
    return `<section class="page"><h1>Account</h1><p class="muted">Your reports, reviews, and saved refill stops in one place.</p>
    <div class="columns"><div class="panel tinted">${state.user ? `<h2>Welcome, ${safe(state.user.username)}</h2><p>${safe(state.user.email)}</p>
        <p class="muted">Member since ${new Date(state.user.createdAt).toLocaleDateString('en-US', {
        month: 'long',
        year: 'numeric'
    })}</p><button data-action="logout">Sign out</button>` : '<h2>Welcome</h2><p>Log in or create an account.</p><div class="actions"><button class="primary" data-modal="login">Log in</button><button data-modal="signup">Sign up</button></div>'}</div>
    <div><div class="panel"><h2>My reports</h2>${state.reports.map((report)=>`<p>${safe(report.name)} · ${chip(report.status)}<br>${safe(report.comment)}</p>`).join('') || '<p class="muted">No reports in this demo session.</p>'}</div>
    <div class="panel"><h2>My reviews</h2>${state.reviews.map((review)=>`<p>${safe(review.name)} · ${review.rating}/5<br>${safe(review.comment)}</p>`).join('') || '<p class="muted">No reviews in this demo session.</p>'}</div>
    <div class="panel"><h2>Saved stations</h2><button data-view="saved">View saved stations</button></div>
    <div class="panel"><h2>Location submissions</h2><div class="actions"><button data-modal="suggest">Suggest a location</button><button data-modal="moderate">Moderation queue</button></div></div></div></div></section>`;
}
function savedView() {
    const items = stations.filter((station)=>state.saved.has(station.id));
    return `<section class="page"><div class="spread"><h1>Your favorite refill stops.</h1><button data-action="back-map">Explore map</button></div>
    <p class="muted">${items.length} saved stations</p><div class="columns"><div>${items.map((station)=>`<div class="panel">${stationCard(station)}<button data-remove="${station.id}" aria-label="Remove ${safe(station.name)} from saved stations">♥ Remove</button></div>`).join('') || '<p>No saved stations.</p>'}</div>
    ${mapPanel(items)}</div></section>`;
}
function render() {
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
    const slot = main.querySelector('.map-canvas');
    if (!slot) return;
    mountMap(slot);
    showPins(pinned.map((station)=>({
            id: station.id,
            lat: station.lat,
            lng: station.lng,
            label: `${station.name}, ${station.status ?? 'no reports yet'}`,
            tone: station.status?.toLowerCase() ?? 'unreported',
            icon: station.status ? statusIcons[station.status] : ''
        })), state.selected);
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
                'Find a refill station',
                `<label>Location type<select name="kind">${options([
                    'Water',
                    ...kinds,
                    'All'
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
                `<p class="muted">Preview refill stations and restrooms along an illustrative route.</p>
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
        <p class="muted">Preview water, restrooms and AEDs within a sample 200 m radius.</p>`,
                'Show locations'
            ];
        case 'report':
            return [
                'Report station status',
                `<p class="muted">${safe(current()?.name ?? '')}</p>
        <fieldset><legend>How is this station right now?</legend><div class="actions">
        ${statuses.map((status)=>`<button type="button" class="status-option ${status.toLowerCase()}" data-status="${status}" aria-pressed="${state.reportStatus === status}">${statusIcons[status]} ${status}</button>`).join('')}</div></fieldset>
        <label>Status comment (optional)<textarea name="comment" rows="2" maxlength="500"></textarea></label>
        <fieldset><legend>Leave a review (optional)</legend><div class="actions stars" aria-label="Rating">
        ${[
                    1,
                    2,
                    3,
                    4,
                    5
                ].map((rating)=>`<button type="button" data-rating="${rating}" aria-label="${rating} out of 5 stars" aria-pressed="false">☆</button>`).join('')}</div>
        <label>Review comment<textarea name="review" rows="2" maxlength="500"></textarea></label></fieldset>`,
                'Submit report'
            ];
        case 'suggest':
            return [
                'Suggest a location',
                `${input('name', 'Location name')}<label>Type<select name="kind">${options(kinds)}</select></label>
        ${input('address', 'Address or map reference')}<label>Notes (optional)<textarea name="notes" maxlength="500"></textarea></label>`,
                'Send to moderation'
            ];
        case 'moderate':
            {
                const entries = state.submissions.map((item)=>`<div class="panel"><h3>${safe(item.name)}</h3><p>${safe(item.kind)} · ${safe(item.address)}</p><p>${item.result}</p>
        ${item.result === 'Pending' ? `<div class="actions"><button type="button" data-approve="${item.id}">Approve</button><button type="button" data-merge="${item.id}">Mark as duplicate</button></div>
        <label>Merge into existing location<select id="merge-${item.id}">${options(stations.map((station)=>station.name))}</select></label>` : ''}</div>`).join('');
                return [
                    'Moderation queue',
                    entries || '<p>No demo submissions yet.</p>',
                    ''
                ];
            }
        case 'login':
        case 'signup':
            return [
                name === 'login' ? 'Welcome back.' : 'Make every refill count.',
                `<div class="actions"><button type="button" data-modal="login" aria-pressed="${name === 'login'}">Log in</button><button type="button" data-modal="signup" aria-pressed="${name === 'signup'}">Sign up</button></div>
        ${name === 'signup' ? input('username', 'Username', 'text', 'autocomplete="username" minlength="3" maxlength="30" pattern="[A-Za-z0-9_.\\-]{3,30}" title="3–30 letters, numbers, dots, dashes or underscores"') : ''}
        ${input('email', 'Email address', 'email', 'autocomplete="email" maxlength="254"')}
        ${name === 'signup' ? input('password', 'Password (at least 8 characters)', 'password', 'autocomplete="new-password" minlength="8" maxlength="128"') : input('password', 'Password', 'password', 'autocomplete="current-password" maxlength="128"')}
        ${name === 'login' ? '<button type="button" data-modal="reset">Forgot password?</button>' : ''}`,
                name === 'login' ? 'Log in' : 'Create account'
            ];
        case 'reset':
            return [
                'Reset password',
                `${input('email', 'Email address', 'email')}`,
                'Preview password reset'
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
    dialog.innerHTML = `<div class="spread"><h2 id="modal-title">${title}</h2><button type="button" class="close" data-action="close" aria-label="Close dialog">×</button></div>
    <form class="form" data-form="${name}"><p id="form-error" role="alert" hidden></p>${body}${submit ? `<button class="primary" type="submit">${submit}</button>` : ''}</form>`;
    if (name === 'filters') {
        dialog.querySelector('select[name=kind]').value = state.kind;
        dialog.querySelector('select[name=mode]').value = state.mode;
    }
    if (!dialog.open) dialog.showModal();
}
function clearSearch() {
    Object.assign(state, {
        route: false,
        transit: '',
        selected: 0,
        bottle: false,
        open: false,
        accessible: false,
        working: false,
        kind: 'Water',
        minutes: 0
    });
}
function selectStation(id) {
    if (state.view !== 'map') clearSearch();
    state.selected = id;
    state.view = 'map';
}
function action(name) {
    switch(name){
        case 'back-map':
            state.view = 'map';
            state.selected = 0;
            break;
        case 'open':
            state.open = !state.open;
            state.selected = 0;
            break;
        case 'bottle':
            state.bottle = !state.bottle;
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
        case 'nearest':
            locate().then(()=>{
                const nearest = visibleStations().find((station)=>water(station) && station.status !== 'Broken' && station.status !== 'Closed' && station.open !== false);
                if (nearest) selectStation(nearest.id);
                else notify('No water stations match this search.');
                render();
                main.querySelector(nearest ? '.back' : '[data-action="nearest"]')?.focus();
            });
            return;
        case 'directions':
            {
                const station = current();
                if (station) window.open(`https://www.google.com/maps/dir/?api=1&destination=${station.lat},${station.lng}&travelmode=walking`, '_blank', 'noopener');
                return;
            }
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
    const { view, station, modal, action: actionName, remove, status, rating, approve, merge } = button.dataset;
    if (view) {
        state.view = view;
        state.selected = 0;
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
            star.textContent = value <= state.rating ? '★' : '☆';
            star.setAttribute('aria-pressed', String(value === state.rating));
        });
    } else if (approve || merge) {
        const item = state.submissions.find((entry)=>entry.id === Number(approve || merge));
        if (!item) return;
        if (approve) item.result = 'Approved in demo';
        else {
            const target = dialog.querySelector(`#merge-${item.id}`).value;
            item.result = `Marked as duplicate of ${target}`;
        }
        openModal('moderate');
        dialog.querySelector('.close')?.focus();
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
                bottle: false,
                selected: 0,
                route: false,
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
            state.submissions.push({
                id: state.submissions.length + 1,
                name: value('name'),
                kind: value('kind'),
                address: value('address'),
                result: 'Pending'
            });
            notify('Location added to the demo moderation queue.');
            break;
        case 'login':
        case 'signup':
            signIn(form, form.dataset.form);
            return;
        case 'reset':
            notify('Password reset isn’t linked yet.');
            break;
    }
    render();
    dialog.close();
});
render();
loadStations();
loadUser();
