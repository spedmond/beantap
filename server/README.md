# RefillMap API

One Node server for both apps. It serves the web app from the repo root and the REST API under
`/api`, so the website and the API share an address and need no CORS setup. The iOS app talks
to the same `/api` routes.

Built with Node 22+, TypeScript, [Hono](https://hono.dev) and `mysql2`. The SQL is plain and
hand-written. The database tables come from the team's DDL; this folder doesn't define them.

## Run it

```sh
cd server
npm install
cp .env.example .env      # then fill in DATABASE_URL (see below)
npm run db:check          # checks the connection, settings and tables
npm run dev               # http://localhost:3000, restarts when you edit a file
```

| Command | What it does |
| --- | --- |
| `npm run dev` | Start with auto-restart |
| `npm start` | Start without auto-restart |
| `npm run db:check` | Test the database connection and report what's missing |
| `npm run import:osm` | Load Boston's water stations from OpenStreetMap (see [below](#load-stations-from-openstreetmap)) |
| `npm test` | Run the tests (see [Tests](#tests)) |
| `npm run typecheck` | Check types |

## Connect to AWS RDS

1. **Find the endpoint.** RDS → Databases → your database → *Connectivity & security*. Note the
   endpoint and port (3306).
2. **Let your computer in.** Set *Publicly accessible* to Yes. In the database's VPC security group,
   add an inbound rule: type *MySQL/Aurora*, source *My IP*. Each teammate adds their own IP. Never
   use `0.0.0.0/0`.
3. **Allow stored programs.** RDS → Parameter groups → *Create*, using the same family as your
   database (e.g. `mysql8.4`). Edit it and set:
   - `log_bin_trust_function_creators` = `1`. Without it, `CREATE FUNCTION` and `CREATE TRIGGER`
     fail with error 1419, because RDS's master user lacks SUPER and backups turn on binary logging.
   - `event_scheduler` = `ON`, for the daily cleanup event.

   Then go to Databases → your database → *Modify* → *DB parameter group*, pick the new group, apply
   immediately, and **reboot** the database.
4. **Create the database and an app user.** Connect in MySQL Workbench as the master user, run
   the team's `BeanTap.sql` (it creates the `beantap` database and its tables), then run:
   ```sql
   CREATE USER 'refillmap_app'@'%' IDENTIFIED BY '<a long random password>';
   GRANT ALL PRIVILEGES ON beantap.* TO 'refillmap_app'@'%';
   ```
   `BeanTap.sql` starts with `DROP DATABASE IF EXISTS beantap`, so running it again deletes all
   data, including imported stations and accounts.
5. **Download Amazon's certificate bundle.** The server refuses to connect to a remote database
   without TLS:
   ```sh
   curl --create-dirs -o certs/rds-global-bundle.pem https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem
   ```
6. **Fill in `server/.env`:**
   ```sh
   DATABASE_URL=mysql://refillmap_app:<password>@<endpoint>:3306/beantap
   DATABASE_CA_FILE=certs/rds-global-bundle.pem
   ```
   URL-encode special characters in the password (`@` → `%40`, `#` → `%23`, `/` → `%2F`).
7. **Create the views and triggers:** `npm run db:objects` (see [Views and triggers](#views-and-triggers)).
   Run it again after `BeanTap.sql`, which drops the database and them with it.
8. **Run `npm run db:check`.** Every line should show ✓. The table lines turn green once the team's
   DDL has been run, the view and trigger lines once `db:objects` has.

To keep costs down, stop the database when nobody is working (AWS starts a stopped database
again after 7 days) and delete it after the semester.

## Tables the API needs

Names and columns the API and the import scripts read and write. The team's DDL can add more
columns; `db:check` reports any missing from the tables the API uses.

Every SQL statement the server and its scripts run is in [`src/queries.ts`](src/queries.ts),
grouped by feature, each with what it does and what its `?` values are. The rest of the code
imports them from there, so that file is exactly what runs.

### Views and triggers

[`sql/views.sql`](sql/views.sql) and [`sql/triggers.sql`](sql/triggers.sql) add these on top of the
team's tables. `npm run db:objects` creates or updates them (both files also run as-is in MySQL
Workbench); `db:check` lists which are missing. The tests create them in the test database too.
`db:objects` first runs [`sql/schema-changes.sql`](sql/schema-changes.sql), each change only if it's
missing: `opening_hours.review_id` (BeanTap.sql has it), and, not yet in BeanTap.sql,
`submission.station_kind`, the `submission_hours` table and `opening_hours.submission_id`.

| Object | What it is | Used by |
| --- | --- | --- |
| `active_station` view | `location` joined to `water_station`, active rows only | the station list, the radius search, the Stats totals |
| `station_status` view | each station's latest report (`ROW_NUMBER()` over `status_report`) | the station list, so pins show a status once reports are saved |
| `neighborhood_coverage` view | stations, per 10,000 residents and residents per station, by neighborhood (`GROUP BY`) | the Stats page |
| `pending_submission` view | pending suggestions with their submitter and location | the moderation queue |
| `submission_before_update` trigger | fills `reviewed_at` when a suggestion is decided; refuses to decide one twice | every write to `submission` |
| `location_before_insert` trigger | gives a user-suggested spot the neighborhood its point is in | `POST /api/submissions` (the imports place their own, in bulk) |
| `status_report_after_insert` trigger | three different people reporting a station missing within 30 days take it off the map | status reports, once they're saved |

Views need nothing special. Triggers need `log_bin_trust_function_creators = 1` on RDS (step 3 of
[Connect to AWS RDS](#connect-to-aws-rds)); without it MySQL refuses them with error 1419 and
`db:objects` says so. To run the trigger tests locally, set the same variable on your test server
(`SET GLOBAL log_bin_trust_function_creators = 1;` as root); otherwise those tests skip.

| Table | Columns | Notes |
| --- | --- | --- |
| `user` | `user_id` INT AUTO_INCREMENT, `username`, `email`, `password_hash`, `role` ENUM('user','moderator','admin'), `created_at` DATETIME | UNIQUE `username` and `email`. `password_hash` needs VARCHAR(255). Emails are stored lowercase. |
| `session` | `token_hash` CHAR(64) PK, `user_id` INT, `created_at` DATETIME, `expires_at` DATETIME | Added to BeanTap.sql (not in the Checkpoint 2 report). FK `user_id` → `user` ON DELETE CASCADE. |
| `location` | `location_id` INT AUTO_INCREMENT, `osm_type`, `osm_id` BIGINT, `name`, `coords` POINT SRID 4326, `address`, `opening_hours_raw`, `source` ENUM('osm','user_submission'), `is_active`, `created_at` DATETIME | Written by `import:osm`. OSM ids are past 2³¹, so `osm_id` must be BIGINT. |
| `water_station` | `location_id` INT PK, `bottle_filler`, `fountain`, `seasonal` | Written by `import:osm`. |
| `opening_hours` | `location_id`, `day_of_week`, `open_time`, `close_time`, `is_24h`, `review_id`, `submission_id` | Written by `import:osm`, by reviews that send hours, and by approving a suggestion that sent hours (see [Opening hours](#opening-hours)). `review_id` → `review` ON DELETE SET NULL is in BeanTap.sql; `submission_id` → `submission` ON DELETE SET NULL is added by `db:objects`. |
| `review` | `review_id`, `location_id`, `user_id`, `rating`, `comment`, `created_at` | Written by `POST /api/stations/:id/reviews`, one per user and station. |
| `neighborhood` | `neighborhood_id`, `name`, `boundary`, `population`, `population_year`, plus `location.neighborhood_id` | Written by `import:neighborhoods`. Only the importers use it. |
| `submission` | `submission_id`, `submitter_id`, `moderator_id`, `coords`, `notes`, `status`, `location_id`, `submitted_at`, `reviewed_at`, `station_kind` | Written by both suggestion endpoints and the moderation queue (see below); `import:osm` reads `status`. Suggested new spots are `location` rows with `source = 'user_submission'` and `is_active = FALSE` until approved. `station_kind` ENUM('bottle_filler','fountain') is the type the suggester says it is (added by `db:objects`). |
| `submission_hours` | `submission_id`, `day_of_week`, `open_time`, `close_time`, `is_24h`; PK (`submission_id`, `day_of_week`) | Opening hours sent with a suggestion, waiting with it (a gray-dot place may already have OpenStreetMap hours, one row a day). → `submission` ON DELETE CASCADE. Approving copies them into `opening_hours`. Created by `db:objects`. |
| `favorite` | `user_id`, `location_id`, `saved_at`; PK (`user_id`, `location_id`) | Saved stations: written by `PUT` and `DELETE /api/me/favorites/:id`. As in BeanTap.sql. |

**Use lowercase table names** (`location`, not `LOCATION`). MySQL on a Mac ignores the case, but
RDS runs on Linux, where `LOCATION` and `location` are different tables and the API's queries
would fail. `db:check` warns about this.

All DATETIME values are stored in UTC. A session row stores the SHA-256 of the token, never the
token itself, so the table can't be used to sign in. Logging out deletes the row.

## Load stations from OpenStreetMap

```sh
npm run import:osm -- --dry-run   # download and show what would be imported; no database needed
npm run import:osm                # download, then write to the database in .env
npm run import:osm -- --cached    # write the last download again (e.g. to RDS after your laptop)
```

This follows the plan in the Checkpoint 2 report: everything tagged `amenity=drinking_water` or
`drinking_water:refill=yes` inside the City of Boston, from the Overpass API. The download takes
one to three minutes, and is saved to `data/osm-stations.json`. The public Overpass server is
often busy, and the script waits and retries when it is.

As of December 2026, Boston has 152 stations in OpenStreetMap. 56 have a bottle filler and 13 are
seasonal. None has opening hours of its own, 22 are inside a park, library or station that does, and
none is a business offering refills.

**What goes where**

| Column | From OpenStreetMap |
| --- | --- |
| `location.name` | The station's `name`, if it has one (1 of 152 does). Otherwise a description: *Bottle filler at Jamaica Pond* (the smallest named park, building or terminal it's in), else *Drinking fountain near Tremont Street* (the nearest named street within 60 m). |
| `location.coords` | The point (a building's center for a refill business) |
| `location.address` | `addr:housenumber` + `addr:street` (fountains rarely have one) |
| `location.opening_hours_raw` | The station's `opening_hours`, unchanged. If it has none, those of the smallest named place it's in (a fountain in a park is usable only while the park is open). |
| `location.source`, `is_active` | `'osm'`, `TRUE` |
| `water_station.bottle_filler` | `bottle=yes`, `fountain=bottle_refill` or `drinking_water:refill=yes` |
| `water_station.fountain` | `amenity=drinking_water`, unless it's `fountain=bottle_refill` |
| `water_station.seasonal` | `seasonal` is set to anything but `no` |

Missing tags count as false: a fountain whose bottle filler nobody recorded gets `bottle_filler = 0`.

**Running it again** updates stations that changed in OpenStreetMap, matching them by `osm_type`
and `osm_id`, and only writes rows that differ. Stations that left OpenStreetMap are set to
`is_active = 0`, not deleted, so their reviews and favorites survive. Places from `import:places`
and stations a moderator approved from a suggestion (an `approved` submission) are left alone, and a
place that OpenStreetMap starts tagging as a refill spot gains its `water_station` row. The importer never sets a
location back to active, so one turned off by "missing" reports stays off. It changes nothing if
the download has fewer than 80% of the active stations, since that's more likely a failed download
than a mass removal. Everything happens in one transaction.

After writing the stations, it also fills `opening_hours` (below) and, once the neighborhoods are
loaded, sets each location's `neighborhood_id`.

### Opening hours

`opening_hours` gets one row per open day, parsed from `opening_hours_raw`, for every OSM location
whose hours fit the table exactly. 9 stations do (61 rows). The other 13 with hours say
`sunrise-sunset`, which a TIME column can't hold, so only `opening_hours_raw` has them, as the
Checkpoint 2 report planned.

| Column | Meaning |
| --- | --- |
| `day_of_week` | 1 = Sunday … 7 = Saturday, the same as MySQL's `DAYOFWEEK()` |
| `open_time`, `close_time` | `close_time` earlier than `open_time` means it closes after midnight. `24:00:00` means midnight at the end of the day. |
| `is_24h` | Open all day; both times are NULL |

A location with some rows is closed on the days that have none. A location with no rows has
unknown hours (most fountains: treat them as always open). The parser reads the common forms
(`24/7`, `06:00-23:30`, `Mo-Fr 07:00-19:00; Sa,Su 09:00-17:00`, `Su off`) and skips anything with
months, sunrise or sunset, two time spans in one day, or comments. Holiday rules (`PH off`) are
ignored. Each run makes the rows match `opening_hours_raw` again and leaves alone user-submitted
locations and locations with hours a user sent (a review's, or an approved suggestion's).

**Hours from reviews.** A review can send hours for any days (`POST /api/stations/:id/reviews`):
each replaces that day's row and points at the review through `review_id`, so the station page can
say who sent it; rows with no `review_id` came from OpenStreetMap. One review relates to up to seven
rows. A day the user marks closed is stored as `00:00`–`00:00`, so it stays different from a day nobody
knows (no row). The sync leaves alone any location with hours from a review, and if a review is
deleted its hours stay, unattributed, until the next sync.

## Load neighborhoods from Analyze Boston

```sh
npm run import:neighborhoods -- --dry-run   # download and show what would be imported; no database needed
npm run import:neighborhoods                # download, then write to the database in .env
npm run import:neighborhoods -- --cached    # write the last download again
```

Fills `neighborhood` with Boston's 26 neighborhoods, then sets `location.neighborhood_id` by
checking which outline each location's point is in. All 152 stations and 6,095 of the 6,154 places
land in one (the rest are on piers and wharves past the outlines). The download is saved to
`data/boston-neighborhoods.json`. Both sources are public domain (PDDL).

The point-in-polygon test runs in the importer, not in MySQL: `ST_Contains` on these curved-earth
outlines takes about 1 ms per test on a small RDS server, which was minutes for 6,000 places. Your
own queries can still use `ST_Contains(n.boundary, l.coords)` for a few locations at a time.

| Column | From |
| --- | --- |
| `name`, `boundary` | [Boston Neighborhood Boundaries](https://data.boston.gov/dataset/bpda-neighborhood-boundaries), rounded to 6 decimal places (about 10 cm). Single polygons are stored as one-polygon MULTIPOLYGONs. |
| `population`, `population_year` | [Historical Boston Population Estimates, Neighborhood Level](https://data.boston.gov/dataset/historical-boston-population-estimates-1950-2020-neighborhood-level): the City Planning Department's 2020 figures, rounded |

The population figures are the City's 2020 estimates, built from Census data, not the Census count
itself: they add up to 699,896, while the 2020 Census counted 675,647 people in Boston. The City
counts Bay Village, the Leather District and the Harbor Islands with their neighbors, so those three
have a NULL population.

8 of the 26 outlines fail `ST_IsValid` (spots where the City's outline touches itself). `ST_Contains`
and `ST_Area` give the right answers for them; functions that build new shapes, such as
`ST_Union`, may not.

Running it again updates neighborhoods by name and keeps their ids. `import:osm` and
`import:places` assign neighborhoods to new locations, so run this one first on a fresh database.

## Load places from OpenStreetMap

```sh
npm run import:places -- --dry-run   # download and show what would be imported; no database needed
npm run import:places                # download, then write to the database in .env
npm run import:places -- --cached    # write the last download again
```

Every named place in the City of Boston that could have a refill station: businesses, libraries,
schools, gyms, parks. 6,154 as of December 2026. They go into `location` (`source = 'osm'`) with
**no `water_station` row**, which is what makes them the map's gray dots instead of stations. The
rules come from PottySpotty's `import-places`: anything tagged `amenity`, `shop`, `tourism`,
`leisure`, `healthcare`, `office` or `craft` with a name, minus things nobody goes to (benches,
parking, ATMs, playgrounds, pitches, artwork…). The download is saved to `data/osm-places.json`.

It matches places by `osm_type` and `osm_id`, writes 500 rows per INSERT, never changes a location
that has a `water_station` row, and marks places that left OpenStreetMap inactive (refusing if fewer
than 80% come back). On a fresh database, run `import:osm`, then `import:neighborhoods`, then this.

The data is © OpenStreetMap contributors under the [ODbL](https://www.openstreetmap.org/copyright),
and both apps must show that credit.

## API reference

Every response is JSON. Errors look like this:

```json
{ "error": "Use at least 8 characters.", "fields": { "password": ["Use at least 8 characters."] } }
```

`fields` appears when specific inputs are wrong, so forms can show the message next to the field.

### Signing in: website vs iOS

- **Website:** send `"session": "cookie"` (the default). The server sets an HttpOnly cookie, so
  JavaScript never sees the token. Use same-origin `fetch`; the browser sends the cookie automatically.
- **iOS:** send `"session": "token"`. The response includes `token` and `expiresAt` (30 days).
  Store the token in the Keychain and send `Authorization: Bearer <token>` with each request. On a
  `401`, sign in again.

### Endpoints

| Method | Path | Sign-in | Body | Success |
| --- | --- | --- | --- | --- |
| GET | `/api/health` | none | none | `200 {"status":"ok","database":"up"}`, or `503` when the database is down |
| POST | `/api/auth/signup` | none | `{username, email, password, session?}` | `201 {user, token?, expiresAt?}` |
| POST | `/api/auth/login` | none | `{login, password, session?}` (`login` is the username or the email; `email` still works in its place) | `200 {user, token?, expiresAt?}` |
| POST | `/api/auth/logout` | cookie or Bearer | none | `204` |
| GET | `/api/me` | required | none | `200 {user}` |
| GET | `/api/me/reviews` | required | none | `200 {reviews}`: the user's reviews, newest first, each `{id, stationId, stationName, rating, comment, createdAt, hoursDays}` |
| GET | `/api/me/favorites` | required | none | `200 {favorites}`: the user's saved stations as location ids, newest first (stations no longer on the map are left out) |
| PUT | `/api/me/favorites/:id` | required | none | `204`: saves the station (again: no change); `404` if it isn't an active station; 300 an hour |
| DELETE | `/api/me/favorites/:id` | required | none | `204`: unsaves it (also when it wasn't saved) |
| GET | `/api/stations` | none | none | `200 {stations}`: every active station |
| GET | `/api/stations/:id/details` | none | none | `200 {hours, reviews}`: the station's opening hours by day (`sentBy` is the user whose review or approved suggestion sent them, null for OpenStreetMap's) and its reviews, newest first |
| POST | `/api/stations/:id/reviews` | required | `{rating, comment?, hours?}` (`hours`: up to seven `{day, kind: "open", open, close}`, `{day, kind: "24h"}` or `{day, kind: "closed"}`, days 1 = Sunday) | `201 {review, hours}`: adds the user's review of the station, or updates it, and puts the hours on those days; 30 an hour |
| GET | `/api/stats` | none | none | `200 {stations, population, perTenThousand, neighborhoods, brokenReports}`: station totals, each neighborhood's stations against its population (most per resident first), and the stations reported broken most in the last 30 days |
| GET | `/api/stations/near?lat=…&lng=…&radius=…` | none | none | `200 {stations}`: stations within `radius` meters (50 to 3,000) of the point, nearest first, each with `meters` |
| GET | `/api/geocode?q=…&lat=…&lng=…` | none | none | `200 {results}`: up to 5 street addresses in and around Boston from HeiGIT's geocoder (same `ORS_API_KEY` as directions), each `{name, area, lat, lng}`; `503` with `reason: "not_configured"` without a key. Answers are kept for an hour, and each IP gets 120 lookups an hour |
| GET | `/api/search?q=…&lat=…&lng=…` | none | none | `200 {results}`: up to 8 places and stations whose name has a word starting with each search word (or whose address contains it); of equally good matches, the nearest to `lat`, `lng` (the map's center) first |
| GET | `/api/places?bbox=west,south,east,north` | none | none | `200 {places, truncated}`: active places in the box that aren't stations (at most 3,000; the box at most 0.2° across) |
| POST | `/api/places/:id/suggestions` | required | `{kind, notes?, hours?}` (`kind` is `"Bottle filler"` or `"Fountain"`; notes up to 500 characters; `hours` as for reviews) | `201 {suggestion}`: a pending `submission` for that place, with its hours in `submission_hours` |
| POST | `/api/submissions` | required | `{name, kind, lat, lng, address?, notes?, hours?}` (the point in or near Boston; `hours` as for reviews) | `201 {suggestion}`: a new spot, hidden until approved, and its pending `submission` |
| GET | `/api/submissions` | moderator or admin | none | `200 {submissions}`: every pending suggestion, oldest first |
| POST | `/api/submissions/:id/approve` | moderator or admin | `{kind}` | `200 {submission}`: the location becomes a station on the map, and the hours sent with it replace those days' hours; `409` if already decided |
| POST | `/api/submissions/:id/reject` | moderator or admin | none | `200 {submission}`: a rejected place can be suggested again; a rejected new spot stays hidden |
| GET | `/api/directions?from=lat,lng&to=<location id>` | none | none | `200 {route}`: a walking route; `503` with `reason: "not_configured"` when there's no `ORS_API_KEY` |

`user` is `{ "id": 3, "username": "eddie", "email": "eddie@example.com", "role": "user", "createdAt": "2026-12-06T17:23:15.000Z" }`.

Each station is `{ "id": 51, "name": "Bottle filler at Boston Common", "lat": 42.35538, "lng": -71.06391, "bottleFiller": true, "fountain": true, "seasonal": false }`.

Each place is `{ "id": 1680, "name": "Frog Pond Café", "lat": 42.3561, "lng": -71.0659, "address": null, "suggested": false }`. `suggested` is true while a suggestion waits for a moderator.

Each pending submission is `{ "id": 7, "submittedAt": "…", "submitter": "walker", "notes": "By the lockers", "lat": 42.3398, "lng": -71.0892, "kind": "Bottle filler", "hours": [{ "day": 2, "open": "07:00", "close": "21:00", "is24h": false }], "place": { "id": 6307, "name": "Gym water fountain", "address": null, "isNew": true, "kind": "Bottle filler" } }`. The top-level `kind` and `hours` are what the suggester sent (`kind` is null on suggestions from before the form asked; a closed day opens and closes at `"00:00"`). `place.kind` is the station row's type: `isNew` is false for a gray-dot place, whose `place.kind` is null until a moderator picks one when approving.

A route is `{ "coordinates": [[lng, lat], …], "distance": 420, "duration": 302, "steps": [{ "instruction": "Turn left onto Fenway", "distance": 78 }] }`
(meters and seconds). It comes from HeiGIT's OpenRouteService (foot-walking) at
`api.heigit.org/openrouteservice/v2/…`; the old `api.openrouteservice.org` address shut down in
November 2026. The key stays on the server. So it can't be used as a free routing service, the
destination must be one of our active locations, the start must be in or near Boston, and each IP
gets 60 routes an hour. Without `ORS_API_KEY` in `.env`, the site's Directions button opens Google
Maps instead.

A suggestion is one `submission` row: `submitter_id` (the signed-in user), `location_id` (the place),
`coords` (copied from the place), `notes`, `station_kind` and `status = 'pending'`, plus a
`submission_hours` row for each day of hours sent. `submission.location_id` is UNIQUE in the team's
DDL, so each place can be suggested once. Approving one adds (or updates) the place's
`water_station` row with the type the moderator chose, and copies its hours into `opening_hours`
with `submission_id` set, replacing those days' rows.

**Input rules:**
- Usernames are 3–30 characters: letters, numbers, `.`, `_` or `-`.
- Passwords are 8–128 characters.
- Emails are trimmed and lowercased.
- Usernames and emails are unique regardless of capitalization.

**Status codes:**

| Code | Meaning |
| --- | --- |
| `400` | Invalid input (see `fields`) |
| `401` | Wrong email or password, or not signed in |
| `403` | Request came from another website, or needs a moderator or admin |
| `409` | Username or email already taken; place already suggested or already a station; suggestion already approved or rejected |
| `413` | Body over 64 KB |
| `415` | Body isn't JSON (send `Content-Type: application/json`) |
| `429` | Too many attempts: 10 logins per username or email or 30 per IP per 15 minutes, 10 sign-ups per IP per hour, 20 suggestions per user per hour (gray dots and new spots together) |

### Try it with curl

```sh
# Sign up as the iOS app would, then use the token
curl -s -H 'content-type: application/json' \
  -d '{"username":"eddie","email":"eddie@example.com","password":"refill-me-please","session":"token"}' \
  http://localhost:3000/api/auth/signup

curl -s -H "authorization: Bearer <token>" http://localhost:3000/api/me
```

## Tests

```sh
npm test    # runs everything that doesn't need a database
TEST_DATABASE_URL=mysql://user:pass@127.0.0.1:3306/refillmap_test npm test   # adds the database tests
```

The database tests **drop and recreate** the `user`, `session`, `location` and `water_station`
tables, so they refuse to run unless the database name ends in `_test`. They use test-only
stand-ins for those tables (`test/fixtures/`), not the team's schema. Don't point them at the real
database.

## Security notes

- Passwords are hashed with scrypt (built into Node, OWASP-recommended settings). Login takes the
  same time whether or not the email has an account.
- Remote database connections require TLS and check both Amazon's certificate chain and the
  hostname.
- Requests that change data are rejected if a browser reports another website as the origin.
- Only top-level `.html`, `.js`, `.css` and image files from the repo root are served, plus the
  three MapLibre files under `/vendor/` (from `node_modules`, so no third-party CDN). `.env`,
  `.ts` sources, docs and `server/` are never served.
- Rate limits are kept in memory, which is fine for one server. Move them to the database if the
  API ever runs as several copies.
