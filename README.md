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

## Backend connection points

| UI flow | Current code | Backend data or action |
| --- | --- | --- |
| Map, filters and station details | `loadStations`, `visibleStations`, `mapView` | **Linked** to `GET /api/stations` (name, coordinates, bottle filler, seasonal). Still needed: opening hours, status, reviews, neighborhood |
| Map drawing and pins | `map.ts`, `mapPanel`, `render` | **Done**: MapLibre with OpenFreeMap tiles; pins at the stations' coordinates |
| Directions | `directions` action | **Linked**: opens Google Maps walking directions to the station |
| Walking route and MBTA | `route` and `transit` form branches | Not linked yet (shows a notice). Route geometry and search radius, or stop ID and radius |
| Reports and reviews | `report` form branch | Create a report or a review using the location ID |
| Favorite stations | `favorite` and `remove` click branches | Read, add, or remove a user's saved locations |
| Account | `signIn`, `signOut`, `loadUser`, `accountView` | **Linked** to `POST /api/auth/signup`, `/login`, `/logout` and `GET /api/me` (login cookie). Still needed: password reset (needs email sending) and the account's own reports, reviews and favorites |
| Analytics | `statsView` | Coverage and recent broken-report rankings |
| New location and moderation | `suggest`, `moderate` branches | Pending submissions, approval and merge by location ID |

For integration, hook these branches up to the team's routes once they are
defined. Treat the demo fixtures as examples. Validate input and enforce
authentication and authorization on the server.
