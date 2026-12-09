# RefillMap frontend

Run it with the server in [`server/`](server/README.md), which serves this frontend and the REST
API together at http://localhost:3000:

```sh
cd server && npm install && npm run dev
```

See [server/README.md](server/README.md) for database setup and the API reference. The map
library and the stations come from that server, so opening the page from another web server
(like `python3 -m http.server`) no longer shows the map.

After editing the TypeScript here, rebuild the JavaScript (the generated files are committed):

```sh
node build.mjs
```

The map is real: MapLibre with OpenFreeMap's free tiles (no API key), showing the stations from
the database. Accounts, saved stations, reviews and opening hours, suggestions, the moderation
queue, search and stats are real. Status reports are still a demo that resets when the page reloads.

## Design system

`styles.css` defines every size once, at the top: a 4 px spacing scale, a type ramp (12/14/16/18/24/30),
three radii (8 for inputs, 12 for cards and dialogs, pill for buttons and chips) and two shadows. Use
the variables instead of new values. The font is Plus Jakarta Sans (SIL Open Font License), installed
with npm and served by our own server from `/vendor/`, so pages don't call Google Fonts. Icons come from `icons.ts` (one line-icon set; no emoji or text
symbols). Buttons that wait on the server use `setBusy`, and lists show skeleton cards while loading.

On phones (720 px and narrower) the map fills the screen and the list or station details sit in a
bottom sheet over it. Its handle can be dragged or tapped to pull the sheet down to a one-line summary
(`setSheet` and the drag handlers in `app.ts`); `setBottomInset` in `map.ts` keeps the map centering
things above the sheet. Selecting a station or place opens the sheet; a new walking route closes it so
the route has the screen.

## Backend connection points

| UI flow | Current code | Backend data or action |
| --- | --- | --- |
| Map, filters and station details | `loadStations`, `visibleStations`, `mapView` | **Linked** to `GET /api/stations` (name, coordinates, bottle filler, seasonal). Additional filters: station type, the longest walk in minutes, wheelchair access, working stations only, and hiding the gray dots (remembered in the browser). Still needed: status, neighborhood |
| Search bar | `searchBar`, `updateSearchList`, `runSearch`, `chooseSearch`, `searchNear`, `nearHead`; `showSearchArea` and `fitSearchArea` in `map.ts` | **Linked** to `GET /api/search` (places and stations by name or address), `GET /api/geocode` (any street address, from HeiGIT's geocoder, looked up when the search has a house number or few places match) and `GET /api/stations/near` (stations within a radius, worked out in SQL with `ST_Distance`). Pick a place, or Near your location, then drag the radius slider (100 m to 2 km, in 50 m steps): the map's circle follows the thumb, and the list of stations inside, nearest first, updates on release |
| Other places (gray dots) and suggesting them | `loadPlaces`, `selectPlace`, `placeDetail`, `suggestPlace`, `kindQuestion`, `hoursEditor`, `showPlaces` in `map.ts` | **Linked** to `GET /api/places?bbox=…` (from zoom 15) and `POST /api/places/:id/suggestions` (signed in). The form asks which type of station it is (required) and, optionally, its opening hours; a moderator approves or rejects it in the queue |
| Map drawing and pins | `map.ts`, `mapPanel`, `render` | **Done**: MapLibre with OpenFreeMap tiles; pins at the stations' coordinates |
| Directions | `getDirections`, `routePanel`, `drawRoute`, `routeFromHere`; `showRoute` in `map.ts` | **Linked** to `GET /api/directions`: a walking route drawn on the map, with turn-by-turn steps (Google Maps if the server has no routing key). The line runs from the blue dot to the pin (the service stops both ends on the nearest path) and drops the part already walked |
| Your location | `startLocation`, `locateMe`, `syncMapControls`, `syncHeading`; `showUserLocation` and `showUserHeading` in `map.ts` | **Done**: blue dot with an accuracy circle, locate, compass (north-up) and zoom buttons, as in PottySpotty. During directions the dot becomes an arrow: the way the phone faces (compass, corrected 14° for Boston's magnetic declination), else the way they're walking (GPS), else the way the route goes. Only asks after a tap; once allowed, the map starts at the blue dot, zoomed in as the locate button does (unless they've already moved the map). The position never leaves the browser except as the start of a route |
| Reviews and opening hours | `reviewsFor`, `hoursFact`, `hoursFields`, `sendReview`, `loadDetails` | **Linked** to `GET /api/stations/:id/details` and `POST /api/stations/:id/reviews`. A station's page shows its hours for the week (open now in Boston time, and who sent them) and its reviews; Write a review takes stars, a comment and, optionally, hours for any days, which go into `opening_hours` linked to the review |
| Status reports | `report` form branch | Not saved yet (demo). Create a report using the location ID |
| Saved stations | `setFavorite`, `loadFavorites`, `savedView` | **Linked** to `GET /api/me/favorites` (loaded on sign-in) and `PUT` / `DELETE /api/me/favorites/:id`, in the team's `favorite` table. The heart changes at once and changes back if the server refuses; signed out, it asks them to log in and then saves |
| Account | `signIn`, `signOut`, `loadUser`, `accountView`, `loadMyReviews` | **Linked** to `POST /api/auth/signup`, `/login`, `/logout`, `GET /api/me` (login cookie) and `GET /api/me/reviews`. One column: who's signed in (and, for staff, the role and normal-view switch), then Your stations (saved stations, and their reviews, each opening its station) and Help the map (Suggest a location; the moderation queue with how many are waiting, for staff). Still needed: password reset (needs email sending) |
| Analytics | `statsView`, `loadStats`, `neighborhoodChart`, `showChartTip` | **Linked** to `GET /api/stats`: station totals, stations per 10,000 residents for each neighborhood (the `neighborhood_coverage` view, a `GROUP BY` over `neighborhood` and `active_station`), what the stations have, the most residents per station, and broken reports from the last 30 days. Ranked bars with a hover and focus readout, and a table view. Broken reports stay empty until reporting saves to `status_report` |
| New location and moderation | `startPlacing`, `suggestSpot`, `openQueue`, `queueEntry`, `decide`; `mapCenter` in `map.ts` | **Linked** to `POST /api/submissions` and the moderation queue (`GET /api/submissions`, `POST /api/submissions/:id/approve` and `/reject`). Suggest a location (on the Account page) asks them to tap the map where the station is (or a gray dot, to suggest that place), then for its name, type (required), address, opening hours and notes; it's saved as a hidden location until a moderator or admin approves it. The queue also holds gray-dot suggestions, and shows the type and hours each one sent; approving copies those hours into the station's opening hours. Still needed: letting people see their own suggestions |

For integration, hook these branches up to the team's routes once they are
defined. Treat the demo fixtures as examples. Validate input and enforce
authentication and authorization on the server.
