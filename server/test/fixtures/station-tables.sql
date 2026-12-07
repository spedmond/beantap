-- TEST-ONLY STAND-IN. This is not the project schema.
-- The team writes the real DDL by hand. These tables exist only so the importers' tests can run,
-- and contain just the columns the importers read and write (listed in server/README.md).
-- The tests drop and recreate them in a database whose name ends in _test.

DROP TABLE IF EXISTS submission;
DROP TABLE IF EXISTS opening_hours;
DROP TABLE IF EXISTS water_station;
DROP TABLE IF EXISTS location;
DROP TABLE IF EXISTS neighborhood;

CREATE TABLE neighborhood (
  neighborhood_id INT AUTO_INCREMENT PRIMARY KEY,
  name            VARCHAR(100) NOT NULL UNIQUE,
  boundary        MULTIPOLYGON NOT NULL SRID 4326,
  population      INT,
  population_year SMALLINT
);

CREATE TABLE location (
  location_id       INT AUTO_INCREMENT PRIMARY KEY,
  osm_type          VARCHAR(10),
  osm_id            BIGINT,
  -- Short on purpose: a test checks that long names are cut to fit.
  name              VARCHAR(40) NOT NULL,
  coords            POINT NOT NULL SRID 4326,
  address           VARCHAR(255),
  opening_hours_raw VARCHAR(255),
  source            ENUM('osm', 'user_submission') NOT NULL,
  is_active         BOOLEAN NOT NULL,
  created_at        DATETIME NOT NULL,
  neighborhood_id   INT,
  FOREIGN KEY (neighborhood_id) REFERENCES neighborhood (neighborhood_id) ON DELETE SET NULL
);

CREATE TABLE water_station (
  location_id   INT PRIMARY KEY,
  bottle_filler BOOLEAN NOT NULL,
  fountain      BOOLEAN NOT NULL,
  seasonal      BOOLEAN NOT NULL,
  FOREIGN KEY (location_id) REFERENCES location (location_id) ON DELETE CASCADE
);

CREATE TABLE opening_hours (
  hours_id    INT AUTO_INCREMENT PRIMARY KEY,
  location_id INT NOT NULL,
  day_of_week TINYINT NOT NULL,
  open_time   TIME,
  close_time  TIME,
  is_24h      BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE KEY (location_id, day_of_week),
  FOREIGN KEY (location_id) REFERENCES location (location_id) ON DELETE CASCADE
);

-- submitter_id has no foreign key here, so auth-tables.sql can be loaded alongside in any order.
CREATE TABLE submission (
  submission_id INT AUTO_INCREMENT PRIMARY KEY,
  submitter_id  INT NOT NULL,
  moderator_id  INT,
  coords        POINT NOT NULL SRID 4326,
  notes         VARCHAR(500),
  status        ENUM('pending', 'approved', 'rejected') NOT NULL DEFAULT 'pending',
  location_id   INT UNIQUE,
  submitted_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at   DATETIME,
  FOREIGN KEY (location_id) REFERENCES location (location_id) ON DELETE SET NULL,
  CHECK (status = 'pending' OR reviewed_at IS NOT NULL)
);
