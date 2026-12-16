-- The operator (OVHcloud, ADR 0021) and the voicemail server (Wazo, ADR 0022) of each organisation (ADR 0036): one of
-- each kind per tenant. `config` holds what is public (URL, billing account, ...); the keys are in `secrets_enc`,
-- encrypted with SECRETS_KEY and never read back by the API.
CREATE TABLE IF NOT EXISTS tenant_integrations (
  tenant_id   text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('operator', 'voicemail')),
  type        text NOT NULL,
  config      jsonb NOT NULL,
  secrets_enc text NOT NULL,
  PRIMARY KEY (tenant_id, kind)
);
