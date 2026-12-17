# Decisions

Decisions taken on @twake/telephony-gateway, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-16, [Architecture] Replicas share their state through PostgreSQL, not Redis

- Decision: several Gateways run behind one Service on one PostgreSQL. The event bus is LISTEN/NOTIFY (`PgEventBus`; larger messages in pieces; presence of the screens announced by each replica, lapsing after 15 s); WebSocket tickets, rate limits and the locks of the periodic jobs (`runExclusive`, `pg_try_advisory_lock`) are in the Store. The in-memory `EventBus` stays for development and tests.
- Decided by: default choice of the orchestrator session on the HA brief of the infrastructure team (dev notes, 2026-12-16: "Bus : LISTEN/NOTIFY, pas Redis"), not yet confirmed by Clément Guyon.
- Why: PostgreSQL is already there; Redis would add a service to run and secure for a few messages a second.
- Scope: `apps/gateway` (`events.ts`, `auth.ts`, `contacts.ts`, `app.ts`, `directory-sync.ts`, `store/`, migration 025). LISTEN needs one direct connection per Gateway: `EVENTS_DATABASE_URL` when a pooler in transaction mode is in front.

## 2026-12-16, [Architecture] Every replica listens to the provider; a lease gates what happens once

- Decision: with several replicas, every Gateway subscribes to its tenants' providers, keeps its own in-memory state (call owners, current presences, woken browsers) and tells its own screens only, never through the shared bus (which carries the events the Gateway itself originates). The side effects that must happen once per event (Web Push, the call history write, the call webhooks, the alert write) are done by the holder of the lease `provider:<tenant>` only, taken through the machinery of the mailbox leases (`VoicemailLeases`, `takeWebhookLease`; `providerLeaseMs`, 45 s by default) and given back on close. It completes the decision above.
- Decided by: the coordinator of the HA work, 2026-12-16, after a first version where only the lease holder listened left the call owners and the presences on that replica alone.
- Why: OpenSIPS sends its events to every subscribed address, so each replica can keep its state; a single listener republishing on the bus made `/calls/:id/…` answer 404 and `/presence` stale on the others, and every replica acting on each event sent N Web Pushes.
- Scope: `apps/gateway/src/app.ts`, `events.ts`, `voicemail-lease.ts`, ADR 0011.

## 2026-12-17, [Tech] The long-lived Postgres pools log an idle connection that Postgres closes

- Decision: `PgStore` (`pool`, `leasePool`) and `SubscriberProvisioner` (the pool it owns) have an `error` listener that logs a warning. The pool drops the broken client and connects again on the next query.
- Decided by: default choice of the orchestrator session, not yet confirmed by Clément Guyon.
- Why: node-postgres emits `error` on a pool when the backend of an idle client ends (restart, failover, idle kill, `DROP DATABASE ... WITH (FORCE)`); with no listener this is an uncaught exception that ends the Gateway, and made the CI of main red since #62 (uncaught 57P01).
- Scope: `apps/gateway` (`store/pg.ts`), `packages/provider-opensips` (`subscriber.ts`).
