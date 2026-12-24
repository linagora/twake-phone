-- The SSO session a WebSocket ticket was asked in: the stream it opens closes when that session ends.
ALTER TABLE ws_tickets ADD COLUMN IF NOT EXISTS session_id text;
ALTER TABLE ws_tickets ADD COLUMN IF NOT EXISTS session_expires_at timestamptz;
