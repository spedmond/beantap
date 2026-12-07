/** Every active refill station with its position and what it has, for the map and the list. */
export const LIST_STATIONS = `
SELECT l.location_id, l.name,
       ST_Latitude(l.coords) AS lat, ST_Longitude(l.coords) AS lng,
       w.bottle_filler, w.fountain, w.seasonal
  FROM location l
  JOIN water_station w ON w.location_id = l.location_id
 WHERE l.is_active
 ORDER BY l.location_id`;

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
 * place fails with ER_DUP_ENTRY. Values: submitter's user id, notes (or null), location id.
 */
export const INSERT_SUGGESTION = `
INSERT INTO submission (submitter_id, coords, notes, location_id)
SELECT ?, l.coords, ?, l.location_id
  FROM location l
 WHERE l.location_id = ?`;

// ── Suggestions and moderation: /api/submissions ────────────────────────────────────────────────
// A suggested new spot becomes a hidden location (source 'user_submission', is_active FALSE) with its
// water_station row, linked from a pending submission (INSERT_SUGGESTION above). Approving one shows
// it on the map; approving a suggestion for a place gives that place its water_station row.

/** A suggested new spot, hidden until approved. Values: name, position (GeoJSON point), address (or null), created at. */
export const INSERT_SUGGESTED_LOCATION = `
INSERT INTO location (name, coords, address, source, is_active, created_at)
VALUES (?, ST_GeomFromGeoJSON(?), ?, 'user_submission', FALSE, ?)`;

/** The moderation queue: pending suggestions, oldest first, with who sent them and what they're about. */
export const PENDING_SUBMISSIONS = `
SELECT s.submission_id, s.notes, s.submitted_at,
       ST_Latitude(s.coords) AS lat, ST_Longitude(s.coords) AS lng,
       u.username AS submitter,
       l.location_id, l.name, l.address, l.source,
       w.bottle_filler, w.fountain
  FROM submission s
  JOIN \`user\` u ON u.user_id = s.submitter_id
  LEFT JOIN location l ON l.location_id = s.location_id
  LEFT JOIN water_station w ON w.location_id = s.location_id
 WHERE s.status = 'pending'
 ORDER BY s.submitted_at, s.submission_id`;

/** A submission about to be decided, locked until the transaction ends. Values: submission id. */
export const SUBMISSION_FOR_REVIEW = `
SELECT s.status, s.location_id, l.source
  FROM submission s
  LEFT JOIN location l ON l.location_id = s.location_id
 WHERE s.submission_id = ?
   FOR UPDATE`;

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

/** Logging in: the account with this email, with its password hash to check. Values: email. */
export const USER_WITH_PASSWORD_BY_EMAIL = `
SELECT u.user_id, u.username, u.email, u.role, u.created_at, u.password_hash
  FROM \`user\` u
 WHERE u.email = ?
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

/** Every opening_hours row now, to compare with what the text says. */
export const ALL_OPENING_HOURS = `
SELECT location_id, day_of_week, open_time, close_time, is_24h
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

/** Every column in this database, to check the team's tables have what the API uses. */
export const TABLE_COLUMNS = `
SELECT TABLE_NAME AS t, COLUMN_NAME AS c, CHARACTER_MAXIMUM_LENGTH AS len
  FROM information_schema.COLUMNS
 WHERE TABLE_SCHEMA = DATABASE()`;
