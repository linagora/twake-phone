-- What the Gateway replicas of one deployment share (HA): the WebSocket tickets, taken once by whichever replica the
-- socket reaches, and the events of each rate limit, counted by all of them. Both on the database's clock.
CREATE TABLE IF NOT EXISTS ws_tickets (
  ticket     text PRIMARY KEY,
  tenant_id  text NOT NULL,
  user_id    text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS ws_tickets_expiry ON ws_tickets (expires_at);

CREATE TABLE IF NOT EXISTS rate_events (
  key text NOT NULL,
  at  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS rate_events_by_key ON rate_events (key, at);
