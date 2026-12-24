-- The numbers in use are confirmed once, the day the Gateway starts holding back the trunks whose numbers are not
-- confirmed: the row says it was done, and when.
CREATE TABLE numbers_in_use (
  done         boolean PRIMARY KEY DEFAULT true CHECK (done),
  confirmed_at timestamptz NOT NULL
);
