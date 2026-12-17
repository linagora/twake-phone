# Decisions

Decisions taken on @twake/provider-opensips, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-16, [Architecture] The tenant of a request is a transaction AVP

- Decision: opensips.cfg.tpl keeps the tenant of a request in `$avp(tenant)` (and its domain in `$avp(domain)`), never in a `$var`; each initial request resolves it again from `sip_domains` by its domain, an unknown domain is refused, and the dialog keeps it for the requests that follow.
- Decided by: the brief of the multi-tenant task (main session, 2026-12-16), applying ADR 0036.
- Why: the script resumes in async routes on other processes, where a `$var` is another process's.
- Scope: docker/opensips/opensips.cfg.tpl; apps/gateway (it writes `sip_domains` through the provider).

## 2026-12-16, [Architecture] A call from the operator takes the tenant of its trunk

- Decision: the tenant of a call on the trunk socket is that of the trunk whose server sent it, never one read from the request's domain; its direct-number query is filtered by that tenant.
- Decided by: the brief of the multi-tenant task (main session, 2026-12-16).
- Why: the operator's request names its own domain, not the organisation's.
- Scope: route[trunk_in], trunks.ts.

## 2026-12-16, [Architecture] Every read of a tenant's table names the tenant

- Decision: every SQL statement on a tenant's table, in opensips.cfg.tpl and in this package, filters by `tenant_id` (`subscriber`: by its domain); twake_outbound() takes the tenant.
- Decided by: the brief of the multi-tenant task (main session, 2026-12-16).
- Why: one statement without it mixes two organisations (ADR 0036, known limit).
- Scope: opensips.cfg.tpl (checked by tenant-isolation.spec.ts), outbound.ts, trunks.ts.

## 2026-12-16, [Product] Call history and alerts never mix two organisations

- Decision: `acc` and `missed_calls` carry `tenant_id`, every event of ours carries it, and each Gateway provider keeps only its own tenant's events and registrations.
- Decided by: the brief of the multi-tenant task (main session, 2026-12-16).
- Why: extension 101 of two organisations would share a history otherwise.
- Scope: opensips.cfg.tpl, index.ts; apps/gateway (passes its tenant to the provider).

## 2026-12-16, [Architecture] Several tenants share one OpenSIPS database

- Decision: one OpenSIPS database serves several tenants, each on its SIP domain; the per-extension tables are keyed by (tenant_id, extension) and a tenant cannot take another's domain. Trunks stay one tenant per database for now.
- Decided by: the brief of the multi-tenant task (main session, 2026-12-16), applying ADR 0036 (which refines ADR 0013 on this point).
- Why: ADR 0036 decided one shared stack for every organisation.
- Scope: subscriber.ts and the tables it creates; apps/gateway/src/providers.ts.
