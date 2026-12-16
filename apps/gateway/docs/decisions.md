# Decisions

Decisions taken on @twake/telephony-gateway, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-16, [Architecture] In multi-tenant mode the tenant is the organisation and never falls back

- Decision: with `MULTI_TENANT=1`, a Cozy instance without `org_id` and a JWT without the `JWT_TENANT_CLAIM` claim are refused (401), and `AUTH_MODE=jwt` without `JWT_TENANT_CLAIM` refuses to start; no fallback to `DEFAULT_TENANT`. `AUTH_MODE=dev` with `NODE_ENV=production` refuses to start. Without the flag nothing changes.
- Decided by: ADR 0036 (one SIP domain and one Wazo tenant per organisation); the fail-closed rule from the infra team's HA and multi-tenant brief
- Why: a fallback puts users of an unknown organisation in a shared tenant, so one customer could see another's data. The dev authenticator trusts an `x-dev-tenant` header, so it must not run in production.
- Scope: `apps/gateway/src/auth.ts`, `docs/ARCHITECTURE.md`.
