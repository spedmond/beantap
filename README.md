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
the database. Route planning, MBTA search, the stats page, opening hours and
availability are still illustrative or missing. Accounts are real (sign up, log in, sign out, and
staying signed in across reloads). Demo reports, reviews, favorites and moderation decisions reset
when the page reloads.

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
| Map, filters and station details | `loadStations`, `visibleStations`, `mapView` | **Linked** to `GET /api/stations` (name, coordinates, bottle filler, seasonal). Still needed: opening hours, status, reviews, neighborhood |
| Other places (gray dots) and suggesting them | `loadPlaces`, `selectPlace`, `placeDetail`, `suggestPlace`, `showPlaces` in `map.ts` | **Linked** to `GET /api/places?bbox=…` (from zoom 15) and `POST /api/places/:id/suggestions` (signed in). Still needed: moderators approving or rejecting suggestions |
| Map drawing and pins | `map.ts`, `mapPanel`, `render` | **Done**: MapLibre with OpenFreeMap tiles; pins at the stations' coordinates |
| Directions | `getDirections`, `routePanel`, `drawRoute`, `routeFromHere`; `showRoute` in `map.ts` | **Linked** to `GET /api/directions`: a walking route drawn on the map, with turn-by-turn steps (Google Maps if the server has no routing key). The line runs from the blue dot to the pin (the service stops both ends on the nearest path) and drops the part already walked |
| Your location | `startLocation`, `locateMe`, `syncMapControls`, `syncHeading`; `showUserLocation` and `showUserHeading` in `map.ts` | **Done**: blue dot with an accuracy circle, locate, compass (north-up) and zoom buttons, as in PottySpotty. During directions the dot becomes an arrow: the way the phone faces (compass, corrected 14° for Boston's magnetic declination), else the way they're walking (GPS), else the way the route goes. Only asks after a tap; the position never leaves the browser except as the start of a route |
| Walking route and MBTA | `route` and `transit` form branches | Not linked yet (shows a notice). Route geometry and search radius, or stop ID and radius |
| Reports and reviews | `report` form branch | Create a report or a review using the location ID |
| Favorite stations | `favorite` and `remove` click branches | Read, add, or remove a user's saved locations |
| Account | `signIn`, `signOut`, `loadUser`, `accountView` | **Linked** to `POST /api/auth/signup`, `/login`, `/logout` and `GET /api/me` (login cookie). Still needed: password reset (needs email sending) and the account's own reports, reviews and favorites |
| Analytics | `statsView` | Coverage and recent broken-report rankings |
| New location and moderation | `startPlacing`, `suggestSpot`, `openQueue`, `queueEntry`, `decide`; `mapCenter` in `map.ts` | **Linked** to `POST /api/submissions` and the moderation queue (`GET /api/submissions`, `POST /api/submissions/:id/approve` and `/reject`). Suggest a location puts a pin in the middle of the map to move onto the spot; the suggestion is saved as a hidden location until a moderator or admin approves it. The queue also holds gray-dot suggestions. Still needed: letting people see their own suggestions |

For integration, hook these branches up to the team's routes once they are
defined. Treat the demo fixtures as examples. Validate input and enforce
authentication and authorization on the server.
