-- TEST-ONLY STAND-IN. This is not the project schema.
-- The team writes the real DDL by hand. These tables exist only so the importers' tests can run,
-- and contain just the columns the importers read and write (listed in server/README.md).
-- The tests drop and recreate them in a database whose name ends in _test.

DROP TABLE IF EXISTS favorite;
DROP TABLE IF EXISTS submission_hours;
DROP TABLE IF EXISTS status_report;
DROP TABLE IF EXISTS opening_hours;
DROP TABLE IF EXISTS submission;
DROP TABLE IF EXISTS review;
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

CREATE TABLE review (
  review_id   INT AUTO_INCREMENT PRIMARY KEY,
  location_id INT NOT NULL,
  user_id     INT NOT NULL,
  rating      TINYINT NOT NULL,
  comment     TEXT,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY (user_id, location_id),
  FOREIGN KEY (location_id) REFERENCES location (location_id) ON DELETE CASCADE,
  CHECK (rating BETWEEN 1 AND 5)
);
CREATE TABLE opening_hours (
  hours_id    INT AUTO_INCREMENT PRIMARY KEY,
  location_id INT NOT NULL,
  day_of_week TINYINT NOT NULL,
  open_time   TIME,
  close_time  TIME,
  is_24h      BOOLEAN NOT NULL DEFAULT FALSE,
  review_id   INT,
  submission_id INT,  -- its foreign key is added after the submission table, below
  UNIQUE KEY (location_id, day_of_week),
  FOREIGN KEY (location_id) REFERENCES location (location_id) ON DELETE CASCADE,
  FOREIGN KEY (review_id) REFERENCES review (review_id) ON DELETE SET NULL,
  CHECK (is_24h OR (open_time IS NOT NULL AND close_time IS NOT NULL))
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
  station_kind  ENUM('bottle_filler', 'fountain'),
  FOREIGN KEY (location_id) REFERENCES location (location_id) ON DELETE SET NULL,
  CHECK (status = 'pending' OR reviewed_at IS NOT NULL)
);

ALTER TABLE opening_hours
  ADD FOREIGN KEY (submission_id) REFERENCES submission (submission_id) ON DELETE SET NULL;

CREATE TABLE submission_hours (
  submission_id INT NOT NULL,
  day_of_week   TINYINT NOT NULL,
  open_time     TIME,
  close_time    TIME,
  is_24h        BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (submission_id, day_of_week),
  FOREIGN KEY (submission_id) REFERENCES submission (submission_id) ON DELETE CASCADE,
  CHECK (day_of_week BETWEEN 1 AND 7),
  CHECK (is_24h OR (open_time IS NOT NULL AND close_time IS NOT NULL))
);

-- user_id has no foreign key here either, for the same reason.
CREATE TABLE favorite (
  user_id     INT NOT NULL,
  location_id INT NOT NULL,
  saved_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, location_id),
  FOREIGN KEY (location_id) REFERENCES location (location_id) ON DELETE CASCADE
);

CREATE TABLE status_report (
  report_id   INT AUTO_INCREMENT PRIMARY KEY,
  location_id INT NOT NULL,
  user_id     INT NOT NULL,
  status      ENUM('working', 'broken', 'dirty', 'missing') NOT NULL,
  comment     VARCHAR(500),
  reported_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (location_id) REFERENCES location (location_id) ON DELETE CASCADE
);
