-- What the platform decided for numbers an organisation says are its own: a range in E.164, from first_number to
-- last_number (same length), confirmed, or refused for a reason of a fixed list. The ranges of one organisation never
-- share a number: the store replaces what a new decision covers.
CREATE TABLE number_decisions (
  tenant_id    text NOT NULL,
  first_number text NOT NULL,
  last_number  text NOT NULL,
  state        text NOT NULL CHECK (state IN ('confirmed', 'refused')),
  reason       text CHECK (reason IN ('not_yours', 'proof_needed', 'other')),
  decided_at   timestamptz NOT NULL,
  decided_by   text NOT NULL,
  PRIMARY KEY (tenant_id, first_number),
  CHECK (length(first_number) = length(last_number) AND first_number <= last_number),
  CHECK ((state = 'refused') = (reason IS NOT NULL))
);
