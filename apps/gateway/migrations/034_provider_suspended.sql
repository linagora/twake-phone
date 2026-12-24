-- A provider configuration kept and not served: its organisation no longer has the phone.
ALTER TABLE provider_configs ADD COLUMN suspended boolean NOT NULL DEFAULT false;
