# Decisions

Decisions taken on @twake/telephony-gateway, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-16, [Architecture] Replicas share their state through PostgreSQL, not Redis

- Decision: several Gateways run behind one Service on one PostgreSQL. The event bus is LISTEN/NOTIFY (`PgEventBus`; larger messages in pieces; presence of the screens announced by each replica, lapsing after 15 s); WebSocket tickets, rate limits and the locks of the periodic jobs (`runExclusive`, `pg_try_advisory_lock`) are in the Store. The in-memory `EventBus` stays for development and tests.
- Decided by: default choice of the orchestrator session on the HA brief of the infrastructure team (dev notes, 2026-12-16: "Bus : LISTEN/NOTIFY, pas Redis"), not yet confirmed by Clément Guyon.
- Why: PostgreSQL is already there; Redis would add a service to run and secure for a few messages a second.
- Scope: `apps/gateway` (`events.ts`, `auth.ts`, `contacts.ts`, `app.ts`, `directory-sync.ts`, `store/`, migration 025). LISTEN needs one direct connection per Gateway: `EVENTS_DATABASE_URL` when a pooler in transaction mode is in front.
