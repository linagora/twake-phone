-- The ring group a call reached the person through, with the name it had then.
ALTER TABLE call_history ADD COLUMN group_number text, ADD COLUMN group_name text;
