/**
 * Every active refill station with its position, what it has, and its latest status report (none
 * yet for most). active_station and station_status are views (server/sql/views.sql).
 */
export const LIST_STATIONS = `
SELECT s.location_id, s.name,
       ST_Latitude(s.coords) AS lat, ST_Longitude(s.coords) AS lng,
       s.bottle_filler, s.fountain, s.seasonal,
       st.status, st.reported_at
  FROM active_station s
  LEFT JOIN station_status st ON st.location_id = s.location_id
 ORDER BY s.location_id`;

/**
 * Refill stations within some meters of a point, nearest first: GET /api/stations/near.
 * ST_Distance on two SRID 4326 points gives meters along the earth's surface. The derived table
 * works out each distance once, so the outer query can filter and sort on it.
 * Values: the point (GeoJSON), the radius in meters.
 */
export const STATIONS_NEAR = `
SELECT *
  FROM (SELECT s.location_id, s.name,
               ST_Latitude(s.coords) AS lat, ST_Longitude(s.coords) AS lng,
               s.bottle_filler, s.fountain, s.seasonal,
               ST_Distance(s.coords, ST_GeomFromGeoJSON(?)) AS meters
          FROM active_station s) AS nearby
 WHERE meters <= ?
 ORDER BY meters`;

// ── Search: GET /api/search ──────────────────────────────────────────────────────────────────────

/**
 * Places and stations whose name has a word starting with each search word (or whose address
 * contains it), best matches first: the whole name, then names starting with the search, then
 * refill stations, then the nearest to the map's center. Values: for each word, `word%`, `% word%` and `%word%`; then the
 * whole search, the whole search followed by %, and the map's center (GeoJSON point).
 */
export const searchLocations = (words: number) => `
SELECT l.location_id, l.name, l.address,
       ST_Latitude(l.coords) AS lat, ST_Longitude(l.coords) AS lng,
       w.location_id IS NOT NULL AS is_station
  FROM location l
  LEFT JOIN water_station w ON w.location_id = l.location_id
 WHERE l.is_active AND l.name IS NOT NULL
   ${Array(words).fill("AND (l.name LIKE ? OR l.name LIKE ? OR l.address LIKE ?)").join("\n   ")}
 ORDER BY l.name = ? DESC, l.name LIKE ? DESC, w.location_id IS NOT NULL DESC, ST_Distance(l.coords, ST_GeomFromGeoJSON(?)), l.name
 LIMIT 8`;

// ── Reviews and opening hours: GET /api/stations/:id/details, POST /api/stations/:id/reviews ────
// A review can come with opening hours: those opening_hours rows point at it (review_id), so the
// station page can say who sent them. Hours that came with an approved suggestion point at it
// instead (submission_id). Rows with neither came from OpenStreetMap.

/** Whether a location is an active refill station (reviews are for stations). Values: location id. */
export const IS_ACTIVE_STATION = `SELECT 1 AS yes FROM active_station WHERE location_id = ?`;

/** A station's opening hours by day, with who sent each day's hours if a user did. Values: location id. */
export const STATION_HOURS = `
SELECT h.day_of_week, h.open_time, h.close_time, h.is_24h,
       COALESCE(reviewer.username, suggester.username) AS sent_by,
       COALESCE(r.created_at, s.submitted_at) AS sent_at
  FROM opening_hours h
  LEFT JOIN review r ON r.review_id = h.review_id
  LEFT JOIN \`user\` reviewer ON reviewer.user_id = r.user_id
  LEFT JOIN submission s ON s.submission_id = h.submission_id
  LEFT JOIN \`user\` suggester ON suggester.user_id = s.submitter_id
 WHERE h.location_id = ?
 ORDER BY h.day_of_week`;

/** A station's reviews, newest first, with how many days of hours each one sent. Values: location id. */
export const STATION_REVIEWS = `
SELECT r.review_id, r.rating, r.comment, r.created_at, u.username,
       (SELECT COUNT(*) FROM opening_hours h WHERE h.review_id = r.review_id) AS hours_days
  FROM review r
  JOIN \`user\` u ON u.user_id = r.user_id
 WHERE r.location_id = ?
 ORDER BY r.created_at DESC, r.review_id DESC`;

/** The signed-in user's reviews, newest first, with the station each is of. Values: user id. */
export const USER_REVIEWS = `
SELECT r.review_id, r.location_id, l.name, r.rating, r.comment, r.created_at,
       (SELECT COUNT(*) FROM opening_hours h WHERE h.review_id = r.review_id) AS hours_days
  FROM review r
  JOIN location l ON l.location_id = r.location_id
 WHERE r.user_id = ?
 ORDER BY r.created_at DESC, r.review_id DESC`;

/**
 * A review, or a newer version of the user's review of that station (one per user and station).
 * LAST_INSERT_ID(review_id) makes insertId the existing review's id when it's an update.
 * Values: location id, user id, rating, comment (or null), written at.
 */
export const UPSERT_REVIEW = `
INSERT INTO review (location_id, user_id, rating, comment, created_at)
VALUES (?, ?, ?, ?, ?) AS sent
    ON DUPLICATE KEY UPDATE review_id = LAST_INSERT_ID(review.review_id),
       rating = sent.rating, comment = sent.comment, created_at = sent.created_at`;

/** Clears one day's hours before a review replaces them. Values: location id, day of week. */
export const DELETE_DAY_HOURS = `
DELETE FROM opening_hours
 WHERE location_id = ? AND day_of_week = ?`;

/**
 * One day's hours, sent with a review. A closed day opens and closes at 00:00.
 * Values: location id, day of week (1 = Sunday), opens, closes (null when open all day), open all day, review id.
 */
export const INSERT_REVIEW_HOURS = `
INSERT INTO opening_hours (location_id, day_of_week, open_time, close_time, is_24h, review_id)
VALUES (?, ?, ?, ?, ?, ?)`;

// ── Saved stations (the team's favorite table): /api/me/favorites ─────────────────────────────

/** A user's saved stations, newest first. Stations that left the map keep their rows but aren't listed. Values: user id. */
export const USER_FAVORITES = `
SELECT f.location_id
  FROM favorite f
  JOIN active_station s ON s.location_id = f.location_id
 WHERE f.user_id = ?
 ORDER BY f.saved_at DESC, f.location_id`;

/** Saves a station; saving it again leaves the first save's time. Values: user id, location id, saved at. */
export const SAVE_FAVORITE = `
INSERT INTO favorite (user_id, location_id, saved_at)
VALUES (?, ?, ?)
    ON DUPLICATE KEY UPDATE saved_at = saved_at`;

/** Values: user id, location id. */
export const REMOVE_FAVORITE = `
DELETE FROM favorite
 WHERE user_id = ? AND location_id = ?`;

// ── Places (the map's gray dots): GET /api/places, POST /api/places/:id/suggestions ─────────────

/**
 * Active places inside the map's view that aren't refill stations, flagged when a suggestion for
 * them is waiting for a moderator.
 * Values: the view as a WKT polygon (latitude first), the most rows to return.
 */
export const PLACES_IN_AREA = `
SELECT l.location_id, l.name, l.address,
       ST_Latitude(l.coords) AS lat, ST_Longitude(l.coords) AS lng,
       EXISTS (SELECT 1 FROM submission s
                WHERE s.location_id = l.location_id AND s.status = 'pending') AS suggested
  FROM location l
 WHERE l.is_active
   AND ST_Within(l.coords, ST_GeomFromText(?, 4326))
   AND NOT EXISTS (SELECT 1 FROM water_station w WHERE w.location_id = l.location_id)
 LIMIT ?`;

/** Before a suggestion: is the place still active, and is it already a station? Values: location id. */
export const PLACE_STATUS = `
SELECT l.is_active,
       EXISTS (SELECT 1 FROM water_station w WHERE w.location_id = l.location_id) AS is_station
  FROM location l
 WHERE l.location_id = ?`;

/**
 * A pending suggestion about a location: a place already on the map, or a new spot added for it
 * (see Suggestions below). Copies the location's position, so the submission still says where even
 * if the location goes away. submission.location_id is UNIQUE, so a second suggestion for the same
 * place fails with ER_DUP_ENTRY.
 * Values: submitter's user id, notes (or null), the type they say it is ('bottle_filler' or 'fountain'), location id.
 */
export const INSERT_SUGGESTION = `
INSERT INTO submission (submitter_id, coords, notes, station_kind, location_id)
SELECT ?, l.coords, ?, ?, l.location_id
  FROM location l
 WHERE l.location_id = ?`;

/**
 * One day of the opening hours sent with a suggestion. A closed day opens and closes at 00:00.
 * Values: submission id, day of week (1 = Sunday), opens, closes (null when open all day), open all day (1 or 0).
 */
export const INSERT_SUBMISSION_HOURS = `
INSERT INTO submission_hours (submission_id, day_of_week, open_time, close_time, is_24h)
VALUES (?, ?, ?, ?, ?)`;

// ── Stats: GET /api/stats ────────────────────────────────────────────────────────────────────────

/** The headline counts: active stations, how many have each feature, and any outside every neighborhood. */
export const STATION_TOTALS = `
SELECT COUNT(*) AS stations,
       COALESCE(SUM(bottle_filler), 0) AS bottle_fillers,
       COALESCE(SUM(fountain), 0) AS fountains,
       COALESCE(SUM(bottle_filler AND fountain), 0) AS both_kinds,
       COALESCE(SUM(seasonal), 0) AS seasonal,
       COALESCE(SUM(neighborhood_id IS NULL), 0) AS outside
  FROM active_station`;

/**
 * Every neighborhood with its stations counted, per 10,000 residents and residents per station,
 * most per resident first. The counting is the neighborhood_coverage view (server/sql/views.sql).
 */
export const STATIONS_BY_NEIGHBORHOOD = `
SELECT neighborhood_id, name, population, population_year, stations, bottle_fillers, per_10k, residents_per_station
  FROM neighborhood_coverage
 ORDER BY per_10k DESC, name`;

/** The stations reported broken most often in the last 30 days. */
export const MOST_REPORTED_BROKEN = `
SELECT l.location_id, l.name, COUNT(*) AS reports, MAX(r.reported_at) AS last_reported
  FROM status_report r
  JOIN location l ON l.location_id = r.location_id
 WHERE r.status = 'broken' AND r.reported_at >= NOW() - INTERVAL 30 DAY
 GROUP BY l.location_id, l.name
 ORDER BY reports DESC, last_reported DESC
 LIMIT 5`;

// ── Suggestions and moderation: /api/submissions ────────────────────────────────────────────────
// A suggested new spot becomes a hidden location (source 'user_submission', is_active FALSE) with its
// water_station row, linked from a pending submission (INSERT_SUGGESTION above). Approving one shows
// it on the map; approving a suggestion for a place gives that place its water_station row.

/** A suggested new spot, hidden until approved. Values: name, position (GeoJSON point), address (or null), created at. */
export const INSERT_SUGGESTED_LOCATION = `
INSERT INTO location (name, coords, address, source, is_active, created_at)
VALUES (?, ST_GeomFromGeoJSON(?), ?, 'user_submission', FALSE, ?)`;

/** The moderation queue, oldest first: the pending_submission view (server/sql/views.sql). */
export const PENDING_SUBMISSIONS = `
SELECT submission_id, notes, submitted_at, station_kind,
       ST_Latitude(coords) AS lat, ST_Longitude(coords) AS lng,
       submitter, location_id, name, address, source, bottle_filler, fountain
  FROM pending_submission
 ORDER BY submitted_at, submission_id`;

/** The opening hours sent with each pending suggestion. */
export const PENDING_SUBMISSION_HOURS = `
SELECT h.submission_id, h.day_of_week, h.open_time, h.close_time, h.is_24h
  FROM submission_hours h
  JOIN pending_submission p ON p.submission_id = h.submission_id
 ORDER BY h.submission_id, h.day_of_week`;

/** A submission about to be decided, locked until the transaction ends. Values: submission id. */
export const SUBMISSION_FOR_REVIEW = `
SELECT s.status, s.location_id, l.source
  FROM submission s
  LEFT JOIN location l ON l.location_id = s.location_id
 WHERE s.submission_id = ?
   FOR UPDATE`;

/**
 * Approving a suggestion with opening hours: first clear the days it sends (a place may have
 * OpenStreetMap hours for them), then copy its days into opening_hours pointing at it.
 * Values: location id, submission id.
 */
export const CLEAR_DAYS_FROM_SUBMISSION = `
DELETE h
  FROM opening_hours h
  JOIN submission_hours sent ON sent.day_of_week = h.day_of_week
 WHERE h.location_id = ? AND sent.submission_id = ?`;

/** Values: location id, submission id. */
export const COPY_SUBMISSION_HOURS = `
INSERT INTO opening_hours (location_id, day_of_week, open_time, close_time, is_24h, submission_id)
SELECT ?, day_of_week, open_time, close_time, is_24h, submission_id
  FROM submission_hours
 WHERE submission_id = ?`;

/** Approving a suggested new spot puts it on the map (places from OpenStreetMap are already active). Values: location id. */
export const SHOW_SUGGESTED_LOCATION = `
UPDATE location
   SET is_active = TRUE
 WHERE location_id = ? AND source = 'user_submission'`;

/** Values: moderator's user id, reviewed at, submission id. */
export const APPROVE_SUBMISSION = `
UPDATE submission
   SET status = 'approved', moderator_id = ?, reviewed_at = ?
 WHERE submission_id = ? AND status = 'pending'`;

/**
 * Values: moderator's user id, reviewed at, the location id to keep, submission id. A rejected
 * suggestion for an OpenStreetMap place keeps null, letting go of the place so it can be suggested
 * again (location_id is UNIQUE); a new spot stays linked, and hidden.
 */
export const REJECT_SUBMISSION = `
UPDATE submission
   SET status = 'rejected', moderator_id = ?, reviewed_at = ?, location_id = ?
 WHERE submission_id = ? AND status = 'pending'`;

// ── Directions: GET /api/directions ─────────────────────────────────────────────────────────────

/** Where an active location is, as the route's destination. Values: location id. */
export const LOCATION_COORDS = `
SELECT ST_Latitude(coords) AS lat, ST_Longitude(coords) AS lng
  FROM location
 WHERE location_id = ? AND is_active`;

// ── Accounts: sign up, log in, roles ─────────────────────────────────────────────────────────────

/**
 * Logging in: the account with this email or username, with its password hash to check. A username
 * can't contain @ and an email always does, so one value can only match one of them. Emails are
 * stored lowercase; usernames compare case-insensitively (the column's collation).
 * Values: the email (lowercased), the username (as typed).
 */
export const USER_WITH_PASSWORD_BY_LOGIN = `
SELECT u.user_id, u.username, u.email, u.role, u.created_at, u.password_hash
  FROM \`user\` u
 WHERE u.email = ? OR u.username = ?
 LIMIT 1`;

/**
 * Signing up: whether the username or email is already used (compared case-insensitively, as the
 * columns' collation does). Values: username, email, username, email.
 */
export const USERNAME_OR_EMAIL_TAKEN = `
SELECT (username = ?) AS username_taken, (email = ?) AS email_taken
  FROM \`user\`
 WHERE username = ? OR email = ?`;

/** A new account; everyone starts as a regular user. Values: username, email, password hash, created at. */
export const INSERT_USER = `
INSERT INTO \`user\` (username, email, password_hash, role, created_at)
VALUES (?, ?, ?, 'user', ?)`;

/** npm run make-admin. Values: role ('user', 'moderator' or 'admin'), email. */
export const SET_USER_ROLE = `
UPDATE \`user\`
   SET role = ?
 WHERE email = ?`;

/** The account with this email, without its password hash. Values: email. */
export const USER_BY_EMAIL = `
SELECT u.user_id, u.username, u.email, u.role, u.created_at
  FROM \`user\` u
 WHERE u.email = ?
 LIMIT 1`;

// ── Sessions: staying signed in ──────────────────────────────────────────────────────────────────
// The table stores only each token's SHA-256, so it can't be used to sign in.

/** Logging in tidies that user's expired sessions first. Values: user id, now. */
export const DELETE_EXPIRED_SESSIONS = `
DELETE FROM \`session\`
 WHERE user_id = ? AND expires_at <= ?`;

/** Values: token hash, user id, created at, expires at. */
export const INSERT_SESSION = `
INSERT INTO \`session\` (token_hash, user_id, created_at, expires_at)
VALUES (?, ?, ?, ?)`;

/** Who's signed in: the user a session token belongs to, unless it expired. Values: token hash, now. */
export const USER_BY_SESSION = `
SELECT u.user_id, u.username, u.email, u.role, u.created_at
  FROM \`session\` s
  JOIN \`user\` u ON u.user_id = s.user_id
 WHERE s.token_hash = ? AND s.expires_at > ?
 LIMIT 1`;

/** Logging out. Values: token hash. */
export const DELETE_SESSION = `
DELETE FROM \`session\`
 WHERE token_hash = ?`;

// ── Health: GET /api/health ──────────────────────────────────────────────────────────────────────

/** Is the database answering? */
export const PING = `SELECT 1`;

// ── Station import: npm run import:osm ───────────────────────────────────────────────────────────
// Matches OpenStreetMap's drinking-water list to our rows by osm_type and osm_id, and writes only
// rows that changed (so an UPDATE trigger, if the team adds one, fires only for real changes).

/**
 * Every location that came from OpenStreetMap, with its station details if it has a water_station
 * row, and whether a moderator approved it from a suggestion (those stay even if OSM drops them).
 */
export const OSM_LOCATIONS_FOR_STATIONS = `
SELECT l.location_id, l.osm_type, l.osm_id, l.is_active, l.name, l.address, l.opening_hours_raw,
       ST_Latitude(l.coords) AS lat, ST_Longitude(l.coords) AS lng,
       w.location_id AS station_id, w.bottle_filler, w.fountain, w.seasonal,
       EXISTS (SELECT 1 FROM submission s
                WHERE s.location_id = l.location_id AND s.status = 'approved') AS approved
  FROM location l
  LEFT JOIN water_station w ON w.location_id = l.location_id
 WHERE l.source = 'osm'`;

/**
 * A new station's location.
 * Values: osm type, osm id, name, position (GeoJSON point), address, opening hours text, created at.
 */
export const INSERT_STATION_LOCATION = `
INSERT INTO location (osm_type, osm_id, name, coords, address, opening_hours_raw, source, is_active, created_at)
VALUES (?, ?, ?, ST_GeomFromGeoJSON(?), ?, ?, 'osm', TRUE, ?)`;

/** A new station's details. Values: location id, bottle filler, fountain, seasonal (1 or 0). */
export const INSERT_WATER_STATION = `
INSERT INTO water_station (location_id, bottle_filler, fountain, seasonal)
VALUES (?, ?, ?, ?)`;

/** Values: name, position (GeoJSON point), address, opening hours text, location id. */
export const UPDATE_STATION_LOCATION = `
UPDATE location
   SET name = ?, coords = ST_GeomFromGeoJSON(?), address = ?, opening_hours_raw = ?
 WHERE location_id = ?`;

/**
 * Adds or updates a station's details; also turns a place (gray dot) into a station when OSM starts
 * listing it. Values: location id, bottle filler, fountain, seasonal, then the three flags again.
 */
export const UPSERT_WATER_STATION = `
INSERT INTO water_station (location_id, bottle_filler, fountain, seasonal)
VALUES (?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE bottle_filler = ?, fountain = ?, seasonal = ?`;

/**
 * Locations that left OpenStreetMap stay in the table, turned off, so their reviews and favorites
 * survive. Used by both imports. Values: a list of location ids.
 */
export const DEACTIVATE_LOCATIONS = `
UPDATE location
   SET is_active = FALSE
 WHERE location_id IN (?)`;

// ── Place import: npm run import:places ──────────────────────────────────────────────────────────

/** Every location that came from OpenStreetMap, and whether it's a station (those are left alone). */
export const OSM_LOCATIONS_FOR_PLACES = `
SELECT l.location_id, l.osm_type, l.osm_id, l.is_active, l.name, l.address,
       ST_Latitude(l.coords) AS lat, ST_Longitude(l.coords) AS lng,
       w.location_id IS NOT NULL AS is_station
  FROM location l
  LEFT JOIN water_station w ON w.location_id = l.location_id
 WHERE l.source = 'osm'`;

/** Values: name, position (GeoJSON point), address, location id. */
export const UPDATE_PLACE_LOCATION = `
UPDATE location
   SET name = ?, coords = ST_GeomFromGeoJSON(?), address = ?
 WHERE location_id = ?`;

/**
 * New places, many per statement (the import sends 500), so thousands of places take a few round
 * trips. Values, for each row: osm type, osm id, name, position (GeoJSON point), address, created at.
 */
export const insertPlaces = (rows: number) => `
INSERT INTO location (osm_type, osm_id, name, coords, address, source, is_active, created_at)
VALUES ${Array(rows).fill("(?, ?, ?, ST_GeomFromGeoJSON(?), ?, 'osm', TRUE, ?)").join(",\n       ")}`;

// ── Opening hours: run by import:osm ─────────────────────────────────────────────────────────────
// Turns each OSM location's opening_hours text into opening_hours rows, rewriting only locations
// whose hours changed.

/** The hours text OpenStreetMap gave each location. */
export const OSM_HOURS_TEXT = `
SELECT location_id, opening_hours_raw
  FROM location
 WHERE source = 'osm'`;

/** Every opening_hours row now, to compare with what the text says; review_id or submission_id marks hours a user sent. */
export const ALL_OPENING_HOURS = `
SELECT location_id, day_of_week, open_time, close_time, is_24h, review_id, submission_id
  FROM opening_hours
 ORDER BY day_of_week`;

/** Values: location id. */
export const DELETE_OPENING_HOURS = `
DELETE FROM opening_hours
 WHERE location_id = ?`;

/** Values: location id, day of week (1 = Sunday … 7 = Saturday, as DAYOFWEEK()), opens, closes, open all day (1 or 0). */
export const INSERT_OPENING_HOURS = `
INSERT INTO opening_hours (location_id, day_of_week, open_time, close_time, is_24h)
VALUES (?, ?, ?, ?, ?)`;

// ── Neighborhoods: npm run import:neighborhoods ─────────────────────────────────────────────────

/** Which neighborhoods are already there (matched by name, so their ids, and links to them, stay). */
export const NEIGHBORHOOD_NAMES = `SELECT name FROM neighborhood`;

/** Values: name, outline (GeoJSON MultiPolygon), population (or null), population year (or null). */
export const INSERT_NEIGHBORHOOD = `
INSERT INTO neighborhood (name, boundary, population, population_year)
VALUES (?, ST_GeomFromGeoJSON(?), ?, ?)`;

/**
 * Updates a neighborhood only if something differs; affectedRows says whether it did. <=> is
 * MySQL's NULL-safe equals, since three neighborhoods have no population figure.
 * Values: outline, population, population year, name, then outline, population, population year again.
 */
export const UPDATE_NEIGHBORHOOD_IF_CHANGED = `
UPDATE neighborhood
   SET boundary = ST_GeomFromGeoJSON(?), population = ?, population_year = ?
 WHERE name = ?
   AND NOT (ST_AsBinary(boundary) = ST_AsBinary(ST_GeomFromGeoJSON(?))
            AND population <=> ? AND population_year <=> ?)`;

/**
 * Every neighborhood's outline, to work out which one each location is in. The point-in-polygon
 * test runs in neighborhoods.ts: MySQL's ST_Contains takes about 1 ms per test on SRID 4326, which
 * is minutes for 6,000 places on a small RDS server.
 */
export const NEIGHBORHOOD_OUTLINES = `
SELECT neighborhood_id, ST_AsGeoJSON(boundary) AS shape
  FROM neighborhood
 ORDER BY neighborhood_id`;

/** Every location's position and current neighborhood. */
export const LOCATION_POINTS = `
SELECT location_id, neighborhood_id, ST_Latitude(coords) AS lat, ST_Longitude(coords) AS lng
  FROM location`;

/**
 * Sets many locations' neighborhoods in one statement (the import sends 500).
 * Values: location id and neighborhood id (or null) for each row, then the list of location ids.
 */
export const setNeighborhoods = (rows: number) => `
UPDATE location
   SET neighborhood_id = CASE location_id ${Array(rows).fill("WHEN ? THEN ?").join(" ")} END
 WHERE location_id IN (?)`;

// ── Database checks: npm run db:check, and the imports before they write ─────────────────────────

/** The server's version and the settings the API depends on. */
export const SERVER_INFO = `
SELECT VERSION() AS version, DATABASE() AS db, @@character_set_database AS charset,
       @@log_bin AS logBin, @@log_bin_trust_function_creators AS trustCreators,
       @@event_scheduler AS events`;

/** Whether this connection is encrypted (a cipher name if so). */
export const SSL_CIPHER = `SHOW SESSION STATUS LIKE 'Ssl_cipher'`;

/** Whether a table has a column, for server/sql/schema-changes.sql. Values: table, column. */
export const COLUMN_EXISTS = `
SELECT COUNT(*) AS n
  FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`;

/** The views and triggers in this database, to check server/sql/ has been run. */
export const VIEWS_AND_TRIGGERS = `
SELECT 'view' AS kind, TABLE_NAME AS name FROM information_schema.VIEWS WHERE TABLE_SCHEMA = DATABASE()
UNION ALL
SELECT 'trigger', TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()`;

/** Every column in this database, to check the team's tables have what the API uses. */
export const TABLE_COLUMNS = `
SELECT TABLE_NAME AS t, COLUMN_NAME AS c, CHARACTER_MAXIMUM_LENGTH AS len
  FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = DATABASE()`;
