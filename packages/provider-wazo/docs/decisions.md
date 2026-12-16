# Decisions

Decisions taken on @twake/provider-wazo, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-16, [Architecture] The Wazo tenant of the mailboxes is named by the `Wazo-Tenant` header

- Decision: `WazoConfig.wazoTenant` (uuid or slug), when given, is sent as `Wazo-Tenant` on every confd and calld request, never on `POST /token`; absent, nothing is sent (the account's own tenant, as before).
- Decided by: infra team brief (HA, multi-tenant and prod), chantier G, applied by the orchestrator session, 2026-12-16
- Why: ADR 0036 puts each organisation in its own Wazo tenant on one platform; confd and calld scope a request to the tenant named by that header (`docker/wazo/bootstrap.py` uses the same name).
- Scope: `packages/provider-wazo`; the Gateway's decision of the same day is in `apps/gateway/docs/decisions.md`.
