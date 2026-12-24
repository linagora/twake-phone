-- The common settings of the platform name a person by email: their member record is found by it, not by reading them all.
CREATE INDEX IF NOT EXISTS operator_state_email ON operator_state (tenant_id, lower(value->>'email')) WHERE value->>'email' IS NOT NULL;
