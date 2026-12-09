-- Triggers: rules the database keeps no matter who writes (the API, an import, or SQL typed by hand).
-- Run after the team's BeanTap.sql and views.sql:
--   npm run db:objects      (from server/; or paste this file into MySQL Workbench)
-- On RDS this needs log_bin_trust_function_creators = 1 in the database's parameter group, or MySQL
-- refuses with error 1419 (server/README.md has the steps). Running it again replaces the triggers.

DELIMITER $$

-- A decision on a suggestion records when it was made, and a decided suggestion can't be decided
-- again. (The API checks too; this holds for any other client.) UTC, like every DATETIME here.
DROP TRIGGER IF EXISTS submission_before_update $$
CREATE TRIGGER submission_before_update
BEFORE UPDATE ON submission
FOR EACH ROW
BEGIN
  IF OLD.status <> 'pending' AND NEW.status <> OLD.status THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'This suggestion was already approved or rejected.';
  END IF;
  IF OLD.status = 'pending' AND NEW.status <> 'pending' AND NEW.reviewed_at IS NULL THEN
    SET NEW.reviewed_at = UTC_TIMESTAMP();
  END IF;
END $$

-- A spot a user suggests gets the neighborhood its point is in, so the Stats page counts it once
-- it's approved. Only user spots: the imports place thousands of points at once, which they do far
-- faster in bulk (ST_Contains takes about 1 ms per neighborhood on SRID 4326).
DROP TRIGGER IF EXISTS location_before_insert $$
CREATE TRIGGER location_before_insert
BEFORE INSERT ON location
FOR EACH ROW
BEGIN
  IF NEW.source = 'user_submission' AND NEW.neighborhood_id IS NULL THEN
    SET NEW.neighborhood_id = (
      SELECT n.neighborhood_id
        FROM neighborhood n
       WHERE ST_Contains(n.boundary, NEW.coords)
       ORDER BY n.neighborhood_id
       LIMIT 1);
  END IF;
END $$

-- Three different people reporting a station missing within 30 days take it off the map.
-- import:osm never switches a location back on, so it stays off until someone fixes the data.
DROP TRIGGER IF EXISTS status_report_after_insert $$
CREATE TRIGGER status_report_after_insert
AFTER INSERT ON status_report
FOR EACH ROW
BEGIN
  IF NEW.status = 'missing' AND (
       SELECT COUNT(DISTINCT r.user_id)
         FROM status_report r
        WHERE r.location_id = NEW.location_id
          AND r.status = 'missing'
          AND r.reported_at >= NEW.reported_at - INTERVAL 30 DAY) >= 3 THEN
    UPDATE location SET is_active = FALSE WHERE location_id = NEW.location_id;
  END IF;
END $$

DELIMITER ;
