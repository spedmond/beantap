-- Views the API reads (see server/src/queries.ts). Run after the team's BeanTap.sql:
--   npm run db:objects      (from server/; or paste this file into MySQL Workbench)
-- CREATE OR REPLACE, so running it again updates the views in place.

-- Refill stations on the map: a location with water_station details that's still active.
-- The station list, the radius search and the Stats totals all start from this.
CREATE OR REPLACE VIEW active_station AS
SELECT l.location_id, l.name, l.address, l.coords, l.neighborhood_id, l.source,
       w.bottle_filler, w.fountain, w.seasonal
  FROM location l
  JOIN water_station w ON w.location_id = l.location_id
 WHERE l.is_active;

-- Each location's latest status report. ROW_NUMBER() numbers a location's reports newest first,
-- and the outer query keeps number 1. Locations without a report have no row.
CREATE OR REPLACE VIEW station_status AS
SELECT location_id, status, reported_at
  FROM (SELECT r.location_id, r.status, r.reported_at,
               ROW_NUMBER() OVER (PARTITION BY r.location_id ORDER BY r.reported_at DESC, r.report_id DESC) AS newest
          FROM status_report r) AS ranked
 WHERE newest = 1;

-- Refill access in each neighborhood, for the Stats page. The LEFT JOIN keeps neighborhoods with no
-- station; the ratios are NULL where the City gives no population (NULLIF avoids dividing by zero).
CREATE OR REPLACE VIEW neighborhood_coverage AS
SELECT n.neighborhood_id, n.name, n.population, n.population_year,
       COUNT(s.location_id) AS stations,
       COALESCE(SUM(s.bottle_filler), 0) AS bottle_fillers,
       ROUND(COUNT(s.location_id) * 10000 / n.population, 2) AS per_10k,
       ROUND(n.population / NULLIF(COUNT(s.location_id), 0)) AS residents_per_station
  FROM neighborhood n
  LEFT JOIN active_station s ON s.neighborhood_id = n.neighborhood_id
 GROUP BY n.neighborhood_id, n.name, n.population, n.population_year;

-- The moderation queue: suggestions waiting for a decision, with who sent them and what they're
-- about (a new spot made for the suggestion, or a place already on the map).
CREATE OR REPLACE VIEW pending_submission AS
SELECT s.submission_id, s.notes, s.submitted_at, s.coords, s.station_kind,
       u.username AS submitter,
       l.location_id, l.name, l.address, l.source,
       w.bottle_filler, w.fountain
  FROM submission s
  JOIN `user` u ON u.user_id = s.submitter_id
  LEFT JOIN location l ON l.location_id = s.location_id
  LEFT JOIN water_station w ON w.location_id = s.location_id
 WHERE s.status = 'pending';
