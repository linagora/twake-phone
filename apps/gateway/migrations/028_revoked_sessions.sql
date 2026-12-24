-- The SSO sessions that ended before their tokens did (back-channel logout, AUTH_MODE=oidc): every replica refuses them.
CREATE TABLE IF NOT EXISTS revoked_sessions (
  session_id text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS revoked_sessions_expiry ON revoked_sessions (expires_at);
