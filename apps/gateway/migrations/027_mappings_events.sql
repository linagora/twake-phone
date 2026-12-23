-- Mappings written from the platform's member events (ADR 081 of twake-adr).
ALTER TABLE user_mappings DROP CONSTRAINT IF EXISTS user_mappings_source_check;
ALTER TABLE user_mappings ADD CONSTRAINT user_mappings_source_check CHECK (source IN ('manual', 'ldap', 'event'));
