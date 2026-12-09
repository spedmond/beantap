-- Changes to the team's tables that BeanTap.sql may not have yet. npm run db:objects applies each
-- one that's still missing (a column it would add, a table it would create), in this order.

-- opening_hours.review_id: hours a user sent with a review (NULL: from OpenStreetMap).
ALTER TABLE opening_hours
  ADD COLUMN review_id INT NULL,
  ADD KEY ix_opening_hours_review (review_id),
  ADD CONSTRAINT fk_opening_hours_review FOREIGN KEY (review_id)
    REFERENCES review (review_id) ON DELETE SET NULL;

-- submission.station_kind: the type of refill station the suggester says it is. NULL on
-- suggestions sent before the form asked. The moderator still settles the type when approving.
ALTER TABLE submission
  ADD COLUMN station_kind ENUM('bottle_filler', 'fountain') NULL;

-- submission_hours: opening hours sent with a suggestion. They wait here with it, since the place
-- may already have OpenStreetMap hours in opening_hours (one row a day); approving copies them over.
-- A closed day opens and closes at 00:00, as in opening_hours.
CREATE TABLE IF NOT EXISTS submission_hours (
  submission_id INT     NOT NULL,
  day_of_week   TINYINT NOT NULL,
  open_time     TIME    NULL,
  close_time    TIME    NULL,
  is_24h        BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (submission_id, day_of_week),
  CONSTRAINT fk_submission_hours_submission FOREIGN KEY (submission_id)
    REFERENCES submission (submission_id) ON DELETE CASCADE,
  CONSTRAINT ck_submission_hours_day CHECK (day_of_week BETWEEN 1 AND 7),
  CONSTRAINT ck_submission_hours_times
    CHECK (is_24h OR (open_time IS NOT NULL AND close_time IS NOT NULL))
);

-- opening_hours.submission_id: hours that came with an approved suggestion (like review_id for a
-- review's). The OpenStreetMap import leaves a location with either alone.
ALTER TABLE opening_hours
  ADD COLUMN submission_id INT NULL,
  ADD KEY ix_opening_hours_submission (submission_id),
  ADD CONSTRAINT fk_opening_hours_submission FOREIGN KEY (submission_id)
    REFERENCES submission (submission_id) ON DELETE SET NULL;
