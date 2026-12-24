-- The Gateway has no directory client: favourite contacts were entries of the directory, and the mappings its
-- synchronisation left would keep the extensions the platform gives. Each person gets theirs from its events.
DROP TABLE IF EXISTS favorites;
DELETE FROM user_mappings WHERE source = 'ldap';
ALTER TABLE user_mappings DROP CONSTRAINT IF EXISTS user_mappings_source_check;
ALTER TABLE user_mappings ADD CONSTRAINT user_mappings_source_check CHECK (source IN ('manual', 'event'));
