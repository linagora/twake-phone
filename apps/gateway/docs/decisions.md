# Decisions

Decisions taken on @twake/telephony-gateway, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-16, [Architecture] The operator (OVH) and the voicemail server (Wazo) are configured per tenant, in the database

- Decision: each tenant has its own OVHcloud operator and Wazo voicemail configuration, stored in `tenant_integrations` with the keys encrypted by `SECRETS_KEY`, set by the tenant's administrators (`/api/v1/admin/operator/config`, `/api/v1/admin/voicemail/config`) and built at each request from the store. The environment only seeds `DEFAULT_TENANT`, once, when nothing is stored. A tenant without a configuration keeps today's answers (409 `OPERATOR_NONE`, 501), with no fallback to `DEFAULT_TENANT`'s.
- Decided by: infra team brief (HA, multi-tenant and prod), chantier G `tenant-operators`, applied by the orchestrator session, 2026-12-16
- Why: ADR 0036 makes one organisation one tenant on a shared stack; an operator account and a Wazo tenant bound to `DEFAULT_TENANT` through the environment cannot serve a second organisation, and a fallback would read another organisation's lines.
- Scope: `apps/gateway`, `packages/provider-wazo` (`wazoTenant`, sent as `Wazo-Tenant`), ADR 0021 and `docs/CONFIGURATION.md`. Replaces the "keys in the environment only" choice of ADR 0021. The stored Wazo configuration takes one `url` or the four API URLs together (same checks as `wazoFromEnv`), so the per-API variables still seed `DEFAULT_TENANT`.
