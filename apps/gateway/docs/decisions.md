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

## 2026-12-16, [Architecture] In multi-tenant mode the tenant is the organisation and never falls back

- Decision: with `MULTI_TENANT=1`, a Cozy instance without `org_id` and a JWT without the `JWT_TENANT_CLAIM` claim are refused (401), and `AUTH_MODE=jwt` without `JWT_TENANT_CLAIM` refuses to start; no fallback to `DEFAULT_TENANT`. `AUTH_MODE=dev` with `NODE_ENV=production` refuses to start. Without the flag nothing changes.
- Decided by: ADR 0036 (one SIP domain and one Wazo tenant per organisation); the fail-closed rule from the infra team's HA and multi-tenant brief
- Why: a fallback puts users of an unknown organisation in a shared tenant, so one customer could see another's data. The dev authenticator trusts an `x-dev-tenant` header, so it must not run in production.
- Scope: `apps/gateway/src/auth.ts`, `docs/ARCHITECTURE.md`.

## 2026-12-16, [Architecture] The operator (OVH) and the voicemail server (Wazo) are configured per tenant, in the database

- Decision: each tenant has its own OVHcloud operator and Wazo voicemail configuration, stored in `tenant_integrations` with the keys encrypted by `SECRETS_KEY`, set by the tenant's administrators (`/api/v1/admin/operator/config`, `/api/v1/admin/voicemail/config`) and built at each request from the store. The environment only seeds `DEFAULT_TENANT`, once, when nothing is stored. A tenant without a configuration keeps today's answers (409 `OPERATOR_NONE`, 501), with no fallback to `DEFAULT_TENANT`'s.
- Decided by: infra team brief (HA, multi-tenant and prod), chantier G `tenant-operators`, applied by the orchestrator session, 2026-12-16
- Why: ADR 0036 makes one organisation one tenant on a shared stack; an operator account and a Wazo tenant bound to `DEFAULT_TENANT` through the environment cannot serve a second organisation, and a fallback would read another organisation's lines.
- Scope: `apps/gateway`, `packages/provider-wazo` (`wazoTenant`, sent as `Wazo-Tenant`), ADR 0021 and `docs/CONFIGURATION.md`. Replaces the "keys in the environment only" choice of ADR 0021. The stored Wazo configuration takes one `url` or the four API URLs together (same checks as `wazoFromEnv`), so the per-API variables still seed `DEFAULT_TENANT`.

## 2026-12-16, [Infra] Metrics on a port of their own, off unless METRICS_PORT is set

- Decision: the Gateway serves Prometheus metrics (`GET /metrics` only, 404 elsewhere) from a second listener on `METRICS_PORT`; unset or empty, nothing listens and nothing is measured. The public application answers 404 on `/metrics`. Metrics are prefixed `twakephone_` and carry no tenant, user, extension, number or call id in a label name or value: HTTP requests by route template and status (one `unmatched` series for unknown paths), WebSocket connections, provider errors, store query duration and errors, calls in progress (a set of call ids kept in memory, shown as a count), and the Node.js defaults. rtpengine's exporter is its own HTTP listener, `RTPENGINE_METRICS_LISTEN` (`--listen-http`), off unless set.
- Decided by: the coordinator of the HA and production work, 2026-12-16 (chantier C of the infra brief).
- Why: a scrape endpoint on the public port would be one proxy rule from the Internet; a port apart is closed by network policy. Per-tenant labels would leak customers and multiply series.
- Scope: `apps/gateway/src/metrics.ts`, `app.ts`, `main.ts`, `docker/rtpengine/entrypoint.sh`, `docs/CONFIGURATION.md`. Known limits: provider errors count `originate` and a lost event stream, not every provider call; a call whose end event is lost stays counted until restart; rtpengine's HTTP listener also accepts its ng control protocol, so `RTPENGINE_METRICS_LISTEN` must be a loopback or private address.

## 2026-12-16, [Infra] Production hygiene of the images and the Gateway

- Decision: Swagger UI (`/docs`) is served in production only when `API_DOCS=1` (read at `buildApp`), and by default elsewhere; the Gateway drains on SIGTERM and SIGINT (`shutdown.ts`: event sockets closed, `app.close()`, exit 0); every base image of `docker/` is pinned by `tag@sha256:digest`; the gateway and web images run under `tini`; OpenSIPS's `mi_fifo` is mode 0600; CI scans the four images with Trivy (HIGH and CRITICAL with a fix fail the build, `.trivyignore` for exceptions); rtpengine stays in user-space mode (`--table=-1`), kernel forwarding (xt_RTPENGINE) is not adopted.
- Decided by: Clément, brief of the infra team (twake-phone-images-prod-readiness), 2026-12-16
- Why: an API explorer in production is attack surface; a rolling update without a drain cuts the event streams; an unpinned base image changes under a build; the MI FIFO needs no other user (the Gateway speaks MI over UDP, the healthcheck only tests that the FIFO exists); kernel forwarding is an infrastructure choice and CPU is sized from a measured call count.
- Scope: `apps/gateway`, `apps/web` (`/healthz`, tini), `docker/` (images, `opensips.cfg.tpl`, README), `.github/workflows/ci.yml`

## 2026-12-17, [Tech] The long-lived Postgres pools log an idle connection that Postgres closes

- Decision: `PgStore` (`pool`, `leasePool`) and `SubscriberProvisioner` (the pool it owns) have an `error` listener that logs a warning. The pool drops the broken client and connects again on the next query.
- Decided by: default choice of the orchestrator session, not yet confirmed by Clément Guyon.
- Why: node-postgres emits `error` on a pool when the backend of an idle client ends (restart, failover, idle kill, `DROP DATABASE ... WITH (FORCE)`); with no listener this is an uncaught exception that ends the Gateway, and made the CI of main red since #62 (uncaught 57P01).
- Scope: `apps/gateway` (`store/pg.ts`), `packages/provider-opensips` (`subscriber.ts`).

## 2026-12-23, [Architecture] What the platform said of a member is kept, dated, and outlives them

- Decision: `MemberAccounts` turns the `b2b.member.*` events into user ↔ extension mappings (`source: 'event'`). A person is the `uuid` of the event (the LDAP `entryUUID`), never the username. What was said of each member stays in `operator_state` (`member:<uuid>`), with the `timestamp` of the last event for their account, username, extension and work number, each apart: an older event changes nothing. A deleted member leaves a record with the dates only, neither name nor numbers, and only a creation later than the deletion brings them back. A message without a valid `timestamp` counts as the oldest, and is logged.
- Decided by: Khaled Ferjani, in ADR 081 of twake-adr (draft, https://github.com/linagora/twake-adr/pull/18). The dates and the record that outlives the member follow ADR 067.
- Why: a message can be delivered twice or late. Without the dates, an older extension replaces the new one, and a creation given again hands an extension back to a deleted member. Removing the extension and the work number publishes two messages at nearly the same time, so one date for both would lose one of them.
- Scope: `apps/gateway` (`member-events.ts`, migration 027). For new deployments: a mapping written under another user id keeps its extension, and the member's own event is then refused as taken. A member is shown under the `displayName` of the events, or their username when these give none. A refused extension is only in the log.

## 2026-12-23, [Architecture] The tokens of the Twake SSO are checked by the shared library

- Decision: `AUTH_MODE=oidc` checks the access tokens with `@linagora/twake-node-oidc`. A person is their `uuid`, their tenant is their organisation, a person of no organisation is refused with or without `MULTI_TENANT`, and a session that the SSO ends is refused by every replica (`revoked_sessions`). `AUTH_MODE=jwt` stays until the browser tests, which rely on it, move to `oidc`.
- Decided by: Khaled Ferjani, 2026-12-23.
- Why: twake-guidelines (`twake-shared-libraries`) asks every Node backend to check its tokens with this library. A signature check alone accepts a token until it expires, even after the person signed out. Phone is sold to organisations only: `DEFAULT_TENANT` would take in anyone the SSO knows.
- Scope: `apps/gateway` (`auth.ts`, `app.ts`, `main.ts`, `store/`, migration 028). The role in the organisation that the library gives (`organizationRole`) is not used here: with `oidc` the administrators are those of `ADMIN_USERS`. A sign-out only ends access to the API: an event stream already open stays open, a WebSocket ticket given just before still opens one for 30 s, and the SIP secret of the extension does not change, so a softphone that has it stays registered. The web app does not sign the person out yet when the Gateway answers 401: that comes with its own move to `@linagora/twake-oidc`.

## 2026-12-23, [Architecture] A trunk that goes elsewhere needs its password again

- Decision: `PUT /admin/trunks/:id` without a password answers 400 `TRUNK_INVALID` when the domain, a server, the registrar, the username or the realm changes and the trunk has a password. Any other change still keeps it.
- Decided by: Khaled Ferjani, 2026-12-23.
- Why: the password was given for one operator, and the kept one must not be used with another.
- Scope: `apps/gateway` (`trunks.ts`), `apps/web` (the trunk form asks for it too).

## 2026-12-23, [Architecture] On a shared stack, a trunk only has public addresses

- Decision: with `MULTI_TENANT=1`, `PUT /admin/trunks/:id` answers 400 `TRUNK_ADDRESS` when the domain, a server, the registrar or a source of the trunk is a private or internal address, one of `WEBHOOK_DENY_NETWORKS`, or a name the DNS gives such an address for (A, plus SRV and NAPTR when it is written without a port), and when a server has no address. A DNS that does not answer gives 503 `TRUNK_DNS`. The registrar only counts for a trunk that registers. Without the flag, any address is taken. OpenSIPS looks names up as the Gateway does, without the search list of `resolv.conf` (`dns_use_search_list=no`), and `WEBHOOK_DENY_NETWORKS` must also hold the public addresses of OpenSIPS, rtpengine and Wazo.
- Decided by: Khaled Ferjani, in ADR 081 of twake-adr (draft, https://github.com/linagora/twake-adr/pull/18)
- Why: on a shared stack the administrators of an organisation write its trunk, and an internal address there would have the SIP server send requests inside the platform's network. On premise the operator's equipment is often on the local network. With the search list, a public name the Gateway accepted (`redis.app`) could be a service of the cluster for OpenSIPS.
- Scope: `apps/gateway` (`trunk-addresses.ts`, `app.ts`, `main.ts`), `apps/web` (the words of the refusal), `docker/opensips` (a host of `RTPENGINE_SOCK` is written in full). Not done yet: ADR 081 also asks for the check when the name is resolved; it is only made when the trunk is saved, and the SIP server resolves the names again later.

## 2026-12-24, [Architecture] The Gateway logs and reports its errors as every Twake backend does

- Decision: the logger and Sentry come from `@linagora/twake-node-telemetry`. Every part of the Gateway writes through the logger made in `main.ts`, and `instrument.ts` starts Sentry before anything else loads. `sentry-scrub.ts` only lets a list of fields go to Sentry, and never the text of an error. A failure that is tried again on its own is logged as `warn`, which Sentry does not get.
- Decided by: Khaled Ferjani, 2026-12-24. The list of fields and the `warn` level were asked for by Quentin Valmori in the review of #85.
- Why: ADR 067 of twake-adr and twake-guidelines (`twake-shared-libraries`) ask every Node backend for it, so that all of them write the same format and mask the same secrets. The text of an error can hold a phone number or a person's name.
- Scope: `apps/gateway` (`main.ts`, `instrument.ts`, `sentry-scrub.ts`, `app.ts`, `voicemail-transcripts.ts`, `store/pg.ts`), `docker/Dockerfile.gateway`. Sentry stays off without `SENTRY_DSN`.

## 2026-12-23, [Architecture] The platform's member events give the extensions, through the shared RabbitMQ client

- Decision: with `RABBITMQ_URL` set, the Gateway keeps its user ↔ extension mappings from the `b2b.member.*` events of the platform and no longer copies them from LDAP. It listens through `@linagora/rabbitmq-client`, on one queue (`twake-phone.members`) that one Gateway reads at a time, one message after the other; a message that cannot be applied is tried again until it is, and only one whose values the database refuses goes to the dead letter queue. No record of the message ids is kept: the same message applied twice changes nothing, and the dates above refuse a late one.
- Decided by: Khaled Ferjani, in ADR 081 of twake-adr (draft, https://github.com/linagora/twake-adr/pull/18).
- Why: the platform decides who has which extension, and twake-guidelines (`twake-shared-libraries`) asks a backend to follow the directory through these events and to use the shared client. Skipping a message, or reading two at once, would apply a member's changes out of order.
- Scope: `apps/gateway` (`member-events.ts`, `main.ts`, `app.ts`). `JWT_USER_CLAIM` must give the `uuid`. Members who had an extension before the queue existed are not known here. Known limits: the telephony of one organisation being down holds the events of all of them, since its groups are read before an extension is given; an extension refused because a group had it is not given when the group goes; two Gateways may give one number to a group and to a member at the same moment. Without `RABBITMQ_URL` nothing changes.

## 2026-12-23, [Architecture] The trunks of an organisation are open to its administrators and to the platform

- Decision: `/admin/trunks*` and `/admin/dids*` also accept the owner and the administrators of the organisation (the roles of `ORG_ADMIN_ROLES`, empty by default, which `AUTH_MODE=oidc` reads with the organisation) and the platform's service (`PLATFORM_TOKEN`), which names the organisation in `X-Organization-Id`. The rest of the administration stays with `ADMIN_ROLE` and `ADMIN_USERS`. A trunk whose domain, servers, registrar, username or realm change needs its password again: the kept one is only for the operator it was given for.
- Decided by: Khaled Ferjani, in ADR 081 of twake-adr (draft, https://github.com/linagora/twake-adr/pull/18)
- Why: an organisation sets its trunk from the admin panel with its administrator's own token, and the platform's operators set it for an organisation from the dashboard. Neither needs the calls listened to, the recordings or the history.
- Scope: `apps/gateway` (`auth.ts`, `admin.ts`, `app.ts`, `trunks.ts`). The platform's token is the one exception to "the identity gives the tenant, never the request". Known limit: a number belongs to the first organisation that enters it (ADR 0036). When organisations may manage their own trunks is in "An organisation manages its trunk while it is alone on the SIP server".

## 2026-12-23, [Architecture] A trunk says which numbers the operator gave, and the free ones are read from them

- Decision: a trunk has `numbers`, blocks of consecutive numbers, and `GET /admin/numbers/free` lists those that are not a direct number, the number a trunk presents or its fallback at the operator. Two trunks never share a number. A change that does not say `numbers` keeps them.
- Decided by: default choice made while implementing ADR 081 of twake-adr (draft, https://github.com/linagora/twake-adr/pull/18), which asks for the free numbers but not how they are known. Not yet confirmed by Quentin Valmori.
- Why: every number stored so far leads to an extension or a group, so nothing says which ones are left. The admin panel and the dashboard offer the free ones when a person gets a work number.
- Scope: `apps/gateway` (`trunks.ts`, `app.ts`), `packages/telephony-types`. The administration screen of the app does not show the blocks yet.

## 2026-12-24, [Architecture] The Gateway has no LDAP client

- Decision: the LDAP client goes, with the directory search, the contact cards, the favourites and the directory synchronisation it fed. The extensions come from the platform's events only, `USER_EXTENSIONS` goes too, and people are searched in Twake Contacts. Should the Gateway need the directory one day, it asks ldap-rest. The demo of the pilot kit publishes `b2b.member.*` events in place of its own directory.
- Decided by: Khaled Ferjani and Quentin Valmori, 2026-12-24.
- Why: twake-guidelines (`twake-shared-libraries`) makes ldap-rest the only way into the directory, and Twake Phone always runs with the platform.
- Scope: `docker/pilot`, `apps/web`, `apps/gateway` and the docs. An install without `RABBITMQ_URL` gives no extension. An install that copied its accounts from LDAP starts again from an empty database: its old mappings would keep the extensions the platform gives. Known limits: Récents and Messagerie show numbers without the names of the directory, until numbers are looked up in Common Contacts; events come one at a time, so the guard that holds back a mass removal of mailboxes only sees what left since its last turn; `MATRIX_USER_TEMPLATE` is filled with the member's `uuid`, so notices need Matrix accounts named after it.

## 2026-12-24, [Architecture] The HTTP server and the shutdown come from the shared library

- Decision: the Gateway starts from `createServer` and `handleSignals` of `@linagora/twake-node-server`. `/health/live` replaces `/health`, `/health/ready` is the probe, and `/ready` stays for its list of what is degraded. An unexpected error answers 500 `server_error` without its text. The SQL layer (`store/pg.ts`, not drizzle) and the event WebSocket (not server-sent events) stay as they are for now.
- Decided by: Khaled Ferjani, 2026-12-24, for the library. Keeping the SQL layer and the WebSocket is a default choice made while implementing, not yet confirmed.
- Why: ADR 067 of twake-adr asks every Node backend for the same server, health routes and shutdown. The app reads the `code` of the 5xx the Gateway answers on purpose (`CLICK_TO_CALL_UNREACHABLE`), so they keep their body, which the library would replace. The store and the event stream work and are tested; moving them changes nothing for the person who calls.
- Scope: `apps/gateway` (`app.ts`, `main.ts`, `shutdown.ts`). A probe on `/health` moves to `/health/live`. A shutdown that takes more than 25 s ends with exit code 1.

## 2026-12-24, [Product] An organisation sets its trunk before it has telephony

- Decision: for an organisation without a provider, `/admin/trunks*`, `/admin/dids*`, `/admin/sites*` and `/admin/numbers/free` work on the store alone, where they answered 404, with the same checks. The provider gets all of it when it starts, as at every start. `GET /admin/trunks/status` answers `active: true` once it has it, `false` before, and the app shows « Enregistré, pas encore actif ». A trunk the provider refuses is left out with its direct numbers and its sites, named in an error of the log and in `refused` of that same route with the reason, and the others are handed over; it is tried again when the trunks change. Any other failure is retried, and logged as an error once.
- Decided by: Khaled Ferjani, 2026-12-24. The same checks, `active`, the error in the log and the trunk left out alone were asked for by Quentin Valmori.
- Why: the administrators configure their trunk in the admin panel, and the free numbers for the members come from it. Neither has to wait for the SIP server.
- Scope: `apps/gateway` (`app.ts`). A provider that cannot have trunks still answers 501. Known limits: what only the provider checks is checked when it starts, not in the form, and the app does not show `refused` yet: the state of a trunk left out is unknown there; a number is unique within an organisation only: two organisations can save the same one, with or without a provider; a trunk saved through a Gateway that does not have the provider yet reaches it at its next start; a direct number cannot lead to a ring group yet, since groups belong to the provider; the platform's service gets an empty list, not a 404, for an organisation that does not exist.

## 2026-12-24, [Architecture] An event stream lasts as long as its SSO session

- Decision: with `AUTH_MODE=oidc`, a WebSocket ticket keeps the SSO session it was asked in. `/ws` refuses a session that ended, and checks an open stream every 30 s: it closes with 1008 once the session is ended at the SSO or the token it was opened with expires. The app then asks for a new ticket. A database that does not answer closes nothing, the next check decides. This replaces the limit on open streams and tickets in "The tokens of the Twake SSO are checked by the shared library".
- Decided by: default choice made while implementing, not yet confirmed by Khaled Ferjani.
- Why: a sign-out ends access to the API at once, and the calls and presences of the event stream follow the same rule. A check on each replica needs no message between them.
- Scope: `apps/gateway` (`app.ts`, `auth.ts`, `store/`, migration 030). An open stream may last 30 s after the sign-out. The SIP secret of the extension still does not change.

## 2026-12-24, [Architecture] The store names the organisation in each transaction

- Decision: a method of `PgStore` that works for one organisation runs in a transaction that starts with `set_config('app.org_id', <tenant>, true)`. The column stays `tenant_id`. This differs from ADR 067 of twake-adr, which opens one transaction for each request: here it is one for each call to the store. The methods that work across organisations (periodic jobs, the webhook queue, lookups by a key unique in the deployment) are listed in `store.spec.ts`, whose test fails when the list and the store differ.
- Decided by: default choice made while implementing, not yet confirmed by Khaled Ferjani.
- Why: ADR 067 asks for row level security, and its policies read this setting. A transaction open for a whole request would hold a database connection while the Gateway waits for the SIP server.
- Scope: `apps/gateway` (`store/pg.ts`). The schema does not change. A read of one statement makes three round trips to the database instead of one, and holds its connection for the three: accepted because the database is next to the Gateway, not yet confirmed. Measured on four common reads (median): 0.1 to 0.4 ms before and after with the database on the same machine; with 1 ms added each way, about 3 ms before and 7 ms after, and with 50 callers at once 1900 to 3900 reads per second before, 1000 to 1400 after.

## 2026-12-24, [Product] A number of a colleague goes with their name

- Decision: the history, the messages of the mailbox and the push notifications name the member who has the number, by their extension or their work number, from what the `b2b.member.*` events said. A number that two members have names nobody. In the mailbox, that name replaces the one the call gave, which the caller chooses.
- Decided by: default choice made while implementing, 2026-12-24. Not yet confirmed by Khaled Ferjani.
- Why: the Gateway already has these names, so it asks no other app for them (ADR 067 of twake-adr).
- Scope: `apps/gateway` (`member-names.ts`, `app.ts`), `packages/telephony-client` (`HistoryItem.remoteName`), `apps/web` (Récents). Known limits: the name is that of whoever has the number now, so an old call from an extension given to someone else since shows the new holder; a caller from outside can forge the number they show, so a name always comes with its number; national numbers are read as French ones (`e164.ts`); a change of name or number shows within 10 seconds; a push for a caller from outside the organisation shows the number alone; the notices in Chat keep the name the call gave.

## 2026-12-24, [Architecture] The store can use two database roles

- Decision: `SYSTEM_DATABASE_URL` gives the store a second address of the same database, with the role that owns the tables. It applies the migrations and runs the methods that work across organisations, listed in `SYSTEM_METHODS` (`store/pg.ts`). `DATABASE_URL` then takes a role that owns no table, for everything done for one organisation. The Gateway gives that role its rights on each start, after the migrations, on the tables listed in `TENANT_TABLES`. Without `SYSTEM_DATABASE_URL`, one role does it all, as before.
- Decided by: Crash-- (CTO), 2026-12-24
- Why: the owner role must see every row, for the migrations and the periodic jobs, so row level security can only apply to another role. A role with `BYPASSRLS` is not needed. The tables are named one by one because the SIP server's tables, in the same schema when it shares the database, have a `tenant_id` too.
- Scope: `apps/gateway` (`main.ts`, `store/pg.ts`). With two roles, a Gateway opens up to 10 connections for each, plus the one of its lease. A migration that adds a table with a `tenant_id` adds it to `TENANT_TABLES`: a test fails otherwise. The role of `DATABASE_URL` needs the use of the schema, or the Gateway does not start. It gets no right on the SIP server's tables: with two roles, `OPENSIPS_DB_URL` must be set, and a provider already saved with `env:DATABASE_URL` must be given another reference.

## 2026-12-24, [Architecture] The Gateway checks its database roles when it starts

- Decision: with `SYSTEM_DATABASE_URL`, the Gateway does not start when the role of `DATABASE_URL` is a superuser, has `BYPASSRLS`, owns a table of `TENANT_TABLES`, or is a member of a role that does, directly or through another one. Nor when a saved provider reaches the SIP server's tables with `env:DATABASE_URL`. With one role or two, `OPENSIPS_DB_URL` is required with `OPENSIPS_WS_URL`: it no longer defaults to `DATABASE_URL`.
- Decided by: Quentin Valmori, 2026-12-24, for the check of the role and for the start refused without `OPENSIPS_DB_URL` with two roles. The members of a role, the saved providers, and `OPENSIPS_DB_URL` required with one role too: default choice made while implementing, not yet confirmed by Khaled Ferjani.
- Why: row level security does not hold such a role, and nothing else says so. The role of `DATABASE_URL` has no right on the SIP server's tables: the old default would fail when the Gateway writes there, not when it starts.
- Scope: `apps/gateway` (`main.ts`, `providers.ts`, `store/pg.ts`), `docker/pilot`. An install with `OPENSIPS_WS_URL` alone sets `OPENSIPS_DB_URL` before its update. With one role, a provider saved with `env:DATABASE_URL` still works. The role is read at the start only: a right given later is seen at the next start.

## 2026-12-24, [Architecture] The picture of a colleague is an address on their Twake Workplace

- Decision: the Gateway keeps the `email` and `workspaceUrl` of the `b2b.member.*` events, and gives with a colleague's name their email and the address of their picture, `https://<workspaceUrl>/public/avatar?fallback=404`. It neither fetches nor keeps the picture. `POST /people/lookup` gives the colleague who has a number.
- Decided by: default choice made while implementing, not yet confirmed by Khaled Ferjani.
- Why: these events already feed the names, and the Workplace is where the person sets their picture. The 404 lets the app show the initials.
- Scope: `apps/gateway` (`member-events.ts`, `member-names.ts`, `app.ts`). A member already known gets both at their next event: an install that has members needs the platform to publish them again.

## 2026-12-24, [Architecture] The Gateway signs the credentials of the platform's TURN relay

- Decision: with `TURN_URLS` and `TURN_SECRET`, the answer of `GET /me/media-session` carries the relay with a credential for the person, signed with the secret the relay shares (coturn's `use-auth-secret`), and `iceServersTtlSec`. The two settings are read at each start and apply to every organisation. `TURN_TTL_SEC` is an hour by default, from 300 to 86400.
- Decided by: the brief of the calls POC on dev (main session, 2026-12-24, asked by Khaled Ferjani) for credentials that end, signed by the Gateway. The settings in the environment for all organisations and the hour: default choice made while implementing, not yet confirmed by Khaled Ferjani.
- Why: one relay serves every organisation (ADR 0036), so its secret is the platform's and not a field of a stored provider. A credential that ends is of no use to someone who copies it later.
- Scope: `apps/gateway` (`providers.ts`, `main.ts`), `packages/provider-opensips`, `packages/softphone`, `packages/telephony-types`, `docs/CONFIGURATION.md`. The `iceServers` of a stored provider are still given, before the relay. A call under way keeps its relay after its credential ended: measured with coturn 4.7, a credential of 45 s and a call of 12 minutes.

## 2026-12-24, [Architecture] No row level security

- Decision: the Gateway does not use the row level security of PostgreSQL. The store's code keeps the organisations apart: in a method that works for one organisation, each statement names it, or uses a key unique in the deployment that the method has just read under it. `isolation.spec.ts` calls each of these methods for one organisation, with and without another one beside it, and expects the same result, the same rows, and the rows of the other one as they were. A method that reaches a table with a `tenant_id` and has no call there fails `store.spec.ts`. This differs from ADR 067 of twake-adr, which asks for row level security.
- Decided by: Crash-- (CTO), 2026-12-24
- Why: row level security ties the Gateway to PostgreSQL.
- Scope: `apps/gateway` (`store/`). The methods that find a row by a key unique in the deployment name no organisation: a route that uses one compares the organisation of the row with the person's. Open question for Crash--: whether `app.org_id` in each transaction and the second database role stay, since both were made for row level security.

## 2026-12-24, [Architecture] The Gateway searches Common Contacts for the person signed in

- Decision: `POST /people/search` asks the search of Common Contacts with the email of the person's token and a shared secret, and gives 20 contacts at most. A contact with the email of a colleague comes with their extension and picture. It is off without `CONTACTS_SEARCH_URL` and `CONTACTS_SEARCH_SECRET`, and needs `AUTH_MODE=oidc`. It completes the decision that people are searched in Twake Contacts.
- Decided by: default choice made while implementing, not yet confirmed by Khaled Ferjani.
- Why: the secret opens the contacts of anyone, so it stays on the server, and the email it searches with must not be the person's to choose. The other modes do not promise that.
- Scope: `apps/gateway` (`contact-search.ts`, `app.ts`, `main.ts`). Common Contacts gives no phone number: a contact who is not a colleague cannot be called from the search.

## 2026-12-24, [Architecture] The store no longer names the organisation in each transaction

- Decision: the store no longer sets `app.org_id`. This replaces "The store names the organisation in each transaction", and answers the open question of "No row level security": the second database role stays.
- Decided by: Crash-- (CTO), 2026-12-24.
- Why: only the policies of row level security would read this setting, and the store does not use row level security. The store keeps the organisations apart in its own code.
- Scope: `apps/gateway` (`store/pg.ts`). The schema does not change: no migration had added a policy. A method of one statement runs it in one round trip, without a transaction around it, and a deadlock still runs it again once. Two checks move from `store.spec.ts` to `pg-two-roles.spec.ts`: the list of the methods that work across organisations, now by the database role they use, and the call in `isolation.spec.ts` for each method that reaches a table with a `tenant_id`.

## 2026-12-24, [Architecture] A conference is looked up within the organisation that asks

- Decision: `getConference`, `getVisio` and `getVisioByMeetRoom` take the organisation, and find nothing for the room of another one. `findConference` finds a room of any organisation, for the callers that only have its id: the events of LiveKit and the check of the dial-in rules. `listRecordingsUnderWay` and `listRecordingsToErase` take an organisation or `EVERY_TENANT`, never nothing.
- Decided by: default choice made while implementing, 2026-12-24. Not yet confirmed by Khaled Ferjani.
- Why: the organisation is part of the question, so a route has no comparison to write after the answer. For these three lookups, this replaces the comparison described in "No row level security".
- Scope: `apps/gateway` (`store/`, `app.ts`, `conference-sweep.ts`, `supervision.ts`). The writes (the PIN, the end of a room, the state of a visio) still take the id alone: their callers have read or created the room first. The answers of the API do not change.

## 2026-12-24, [Architecture] The search finds the colleagues too

- Decision: `POST /people/search` adds the members of the person's own organisation whose name or email matches, before the contacts, with one row for each email and 20 rows at most. Those who have an extension come first. Every word typed must be in the name or in the email before the @, whatever the accents, the case, the apostrophes and the hyphens. A whole email works too; a domain alone finds nobody. When only the contacts or only the members can be read, it gives what it has, and 503 when that is nobody.
- Decided by: rezk2ll (platform team), 2026-12-24, for the colleagues in the search. The way names match: default choice made while implementing, not yet confirmed by Khaled Ferjani.
- Why: Common Contacts looks in the contacts of the person and in those of their mail domain, where a colleague may not be. Colleagues come first because they have an extension to call.
- Scope: `apps/gateway` (`people-search.ts`, `app.ts`). A member without an email, or whose email another member has, is not found by name.

## 2026-12-24, [Architecture] The isolation check runs on PostgreSQL only

- Decision: `isolation.spec.ts` checks `PgStore`, and only when `TEST_DATABASE_URL` names a database, as CI does. `MemoryStore` has no such check: what it shares with `PgStore` is the contract of `store.spec.ts`, which runs on both. This corrects "No row level security", which reads as if the organisations were checked apart whatever the store. The two database roles stay, as "The store no longer names the organisation in each transaction" says.
- Decided by: Crash-- (CTO), 2026-12-24, in review, for the correction and for the two roles.
- Why: an entry says what its test covers, and this one covers one of the two stores.
- Scope: this file. No code changes. Not done: the same check on `MemoryStore`.

## 2026-12-24, [Architecture] The signed TURN credentials are a default choice, not yet confirmed

- Decision: nothing new. This corrects the "Decided by" of "The Gateway signs the credentials of the platform's TURN relay", which named a brief: no person decided it.
- Decided by: default choice made while implementing, not yet confirmed by Khaled Ferjani. This holds for the whole choice: credentials that end, signed by the Gateway, the life of an hour, and the settings in the environment for every organisation.
- Why: a brief is not a person, and an entry that names one reads as confirmed when it is not.
- Scope: this file, and the entry "A media session carries a TURN credential made for it" of `packages/provider-opensips/docs/decisions.md`, corrected there the same way. What the relay itself must be set with is in `docs/CONFIGURATION.md`.

## 2026-12-24, [Product] An organisation manages its trunk while it is alone on the SIP server

- Decision: with `ORG_ADMIN_ROLES` set, the Gateway does not start when two organisations have an OpenSIPS provider. It does not start either when two organisations entered the same number, as a direct number or among the numbers of a trunk. The network of OpenSIPS is a condition of deployment, production included: of the private addresses, it reaches only the services it uses, each on its port.
- Decided by: Crash-- (CTO), 2026-12-24
- Why: a number belongs to the first organisation that enters it, and the platform does not confirm the numbers yet. An organisation alone on the server takes nobody's calls. The address of a trunk is checked when it is saved, and its name may give another one later.
- Scope: `apps/gateway` (`admin.ts`, `trunks.ts`, `main.ts`), `docs/CONFIGURATION.md`. Only the organisations with a provider are compared (default choice, not yet confirmed): the numbers of the others carry no call, and one of them could otherwise keep the Gateway from starting. Known limit: two Gateways with a database each on one OpenSIPS server do not see each other here; the server's own database still refuses a number twice.

## 2026-12-24, [Architecture] The Gateway keeps the language of a member from the common settings of the platform

- Decision: with `USER_SETTINGS_EXCHANGE`, the Gateway reads the `user.settings.updated` messages of the common settings, on a queue of its own, and keeps the language of the member who has the email, beside their member record. `GET /me` gives it. Nothing else of the message is kept, and nothing of someone who is no member. The language goes with a member who is deleted.
- Decided by: rezk2ll (platform team), 2026-12-24, for an app that keeps its own settings where the common settings are not enabled. The rest: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the messages name a person by email, which the Gateway knows from the member events. The settings read over HTTP are found by the id in the token, which is not the one they are stored under for a member of an organisation.
- Scope: `apps/gateway` (`user-language.ts`, `platform-queue.ts`, `main.ts`), `docs/CONFIGURATION.md`. Known limit: the language is known after the person's first change of settings.

## 2026-12-24, [Product] An organisation changes its trunks 20 times a minute at most

- Decision: `PUT` and `DELETE` of `/admin/trunks/:id`, and `DELETE` of its `/operator/fallback`, are counted per organisation, 20 a minute, and those of `/admin/dids/:id` apart, 60 a minute. Past it, 429 `TRUNK_RATE`. Refused changes count, whoever asks: an administrator or the platform's service.
- Decided by: default choice made while implementing trunks per organisation. Not yet confirmed.
- Why: each change is written to the SIP server that every organisation shares, which reads its trunks again.
- Scope: `apps/gateway` (`app.ts`), and the words of the admin panel. A script that enters many ranges of direct numbers has to wait when it gets a 429.

## 2026-12-24, [Product] The platform confirms the numbers of a trunk

- Decision: on a platform of several organisations, the numbers of a trunk carry calls once the platform has confirmed them. What is checked is what the SIP server is given: a range of direct numbers when all of it is confirmed, a trunk when the number it presents is. A trunk kept back takes its direct numbers and its sites with it. The state of a block (`waiting`, `confirmed`, `refused`) is worked out from the platform's decisions and never kept with the trunk. Numbers added to confirmed ones wait and the confirmed ones go on working. A refusal has one reason of a fixed list (`not_yours`, `proof_needed`, `other`), no free text. The administrator of the organisation proposes its numbers by writing its trunks, and the platform team activates them from the dashboard. The numbers in use on the day calls start being held back are confirmed by the migration that ships with it. The operator's own list of the account's numbers (OVH first) comes next.
- Decided by: Quentin Valmori (CTO), 2026-12-24, for who proposes and who activates, the confirmation of the numbers in use at the migration, and OVH next. The rest (what is checked, the states, the reasons, what a block that is not confirmed does) is a default choice made while implementing, not yet confirmed by Quentin Valmori or Khaled Ferjani.
- Why: an operator gives a number to one customer, and the platform is the one that can check which. A trunk write replaces its blocks whole, so a state kept there would have to survive each write. A fixed list of reasons keeps what one organisation reads free of anything about another.
- Scope: `apps/gateway` (`number-claims.ts`: the functions only, nothing calls them yet). They take the organisation and count its decisions only; what is no range in E.164, in order, is never confirmed. The blocks of a trunk never reach the SIP server: a trunk whose presented number is confirmed works, calls go out under that number, and a direct number of a block that is not confirmed leads nowhere until it is. Still to come: the store of the decisions, the platform's routes, and the hand-over to the SIP server. The hand-over and the confirmation of the numbers in use go in one change, so that no trunk in service is cut, emergency calls included: a trunk kept back carries none.

## 2026-12-24, [Architecture] The store keeps the platform's decisions about numbers

- Decision: the table `number_decisions` keeps, for each organisation, the ranges the platform confirmed or refused, with when and by what (`decided_by`, a plain value: a person today, a check of the operator's list or a test call later). One decision a number: a new one replaces what it covers. A confirmation of numbers another organisation is confirmed for is not kept. Confirming is a method across organisations, in one transaction with that check; reading and trimming the decisions of one organisation run in its own transaction. Both writers take the same advisory lock first.
- Decided by: default choice made while implementing, not yet confirmed by Khaled Ferjani.
- Why: the check and the write must see the same rows, and a role limited to one organisation cannot read another's confirmation. The lock is one for the whole table because decisions are rare.
- Scope: `apps/gateway` (`store/`, migration 032). The table has no row security, as the others: each statement names its organisation, and the two methods across organisations are listed in `SYSTEM_METHODS`. It replaces nothing in the entry above.

## 2026-12-24, [Architecture] The version of the common settings says which language is the last

- Decision: the language kept is the one of the highest `version` of a person's common settings. The timestamp is not read. A message without a version counts as the oldest, and a language kept before this has no version, so the next message replaces it. The member is found by an index on the email of the member records. This replaces the order by time of "The Gateway keeps the language of a member from the common settings of the platform".
- Decided by: Crash-- (CTO), 2026-12-24, in review, for the version and the index.
- Why: the common settings raise the version at each change, and ask their consumers to compare it. When they send everyone's settings again, each message carries the time it is sent, so settings read before a change could undo it. The person is found by email, not by `nickname`: the message has no `uuid`, and a username is not unique across organisations.
- Scope: `apps/gateway` (`user-language.ts`, `store/`, `migrations/031_member_email.sql`).

## 2026-12-24, [Product] The work number of a member rings their extension

- Decision: the work number that a `b2b.member.*` event gives is a direct number of the member's extension, with nothing to enter by hand. It goes on the trunk whose blocks of numbers have it, else on the trunk of a range of direct numbers that covers it. A number that neither covers (a mobile, a number at another operator) is left alone: it does not ring the extension and is never presented. When an administrator gave the same number a target, the administrator's entry wins. A member who is disabled, deleted or without an extension gets nothing, and a number that several members have rings none of them.
- Decided by: default choice, not yet confirmed by Quentin Valmori.
- Why: the platform already knows the number and the extension of each member, so nobody enters them twice.
- Scope: `apps/gateway` (`work-numbers.ts`, `member-events.ts`, `app.ts`, `operator.ts`), `packages/provider-opensips` (`trunks.ts`, `index.ts`), `docker/opensips`.
  - These numbers are computed, never stored: `GET /admin/dids` does not list them, `GET /admin/numbers/free` counts them as taken.
  - A range by last digits that covers one is cut around it before the SIP server gets it, so no number is in two ranges there. The number keeps the fallback of that range.
  - The member presents their work number when they call out, unless an administrator gave their extension a number: that one stays presented.
  - A number that another organisation has is left out and logged, and the trunk stays. It is tried again at the next change of the organisation, or at the next start.
  - The number of a site has to be in a range an administrator entered: a work number that only a block covers can go with its member.
  - Changes reach the SIP server about a second after the event, together.
  - A record of the operator older than the last change of a work number enters nobody's history.

## 2026-12-24, [Product] The platform's service decides the numbers, an organisation reads where they stand

- Decision: `PUT /admin/numbers/decisions` confirms or refuses a range for the organisation the request names, and only the platform's service may call it (`PLATFORM_TOKEN`): an administrator of the organisation, or of the deployment, gets 403. A decision covers numbers the organisation declares on its trunks, all of them or none: nothing is confirmed ahead of a trunk. `decidedBy` is given by the service and kept as it is. `GET /admin/numbers/claims` gives the state of each declared range to the administrators of the organisation's trunks and to the service. An organisation reads its own ranges and the reason of a refusal, never who decided nor the name of another organisation; the service is told which organisation already has a number.
- Decided by: Quentin Valmori (CTO), 2026-12-24, for the platform that activates and the administrator who proposes. The routes, the refusal of numbers not declared and `decidedBy`: default choice made while implementing, not yet confirmed by Quentin Valmori or Khaled Ferjani.
- Why: the one who asks for a number must not be the one who grants it. A confirmation of numbers nobody declares would wait for the first organisation that writes them.
- Scope: `apps/gateway` (`number-routes.ts`, `app.ts`). These decisions hold no call back yet: the hand-over to the SIP server comes with the confirmation of the numbers in use. Not done: one list of what waits in every organisation, for the dashboard.

## 2026-12-24, [Product] A trunk carries calls once the platform confirmed its number, and the numbers in use are confirmed once

- Decision: with `MULTI_TENANT=1`, the SIP server is handed a trunk only when the number it presents is confirmed for its organisation, and a direct number or a work number only when it is confirmed too. The others stay saved and carry no call: `GET /admin/trunks/status` lists them in `refused` with `NUMBERS_WAITING` or `NUMBERS_REFUSED`. A decision of the platform is handed at once. At the first start with this rule, once in the life of the deployment, every number an organisation already declares is confirmed for it (`decidedBy: migration`), in one transaction with the mark that says it was done. A number two organisations declare goes to the one whose trunk is the oldest (`trunk_configs.created_at`, then the organisation id), the other one waits, and an error line in the log names both and the number. Nothing is held back until this confirmation went through. This replaces "These decisions hold no call back yet" of the entry above.
- Decided by: Quentin Valmori (CTO), 2026-12-24, for holding a trunk back until the platform confirms. Confirming the numbers in use at the first start, who keeps a number declared twice, and holding nothing back while that step fails: default choice made while implementing, not yet confirmed by Quentin Valmori or Khaled Ferjani.
- Why: a number must not carry the calls of an organisation that only says it is its own. The trunks that work today keep working through the deployment of the rule, and a Gateway that cannot reach its database takes no number from the SIP server.
- Scope: `apps/gateway` (`app.ts`, `number-claims.ts`, the store, migration 033). A deployment of one organisation holds nothing back. Not done: what was decided for the numbers of a trunk that is removed stays until the platform decides again (done by "The numbers an organisation no longer declares lose their confirmation" below).

## 2026-12-24, [Tech] With several organisations, the start does not compare their numbers

- Decision: with `MULTI_TENANT=1`, the Gateway starts when two organisations declare the same number: the one it is confirmed for has it, the other one waits. Without `MULTI_TENANT=1` nothing is confirmed, and the Gateway still does not start in that case. This replaces, for `MULTI_TENANT=1` only, "It does not start either when two organisations entered the same number" of an earlier entry.
- When the numbers in use are confirmed, a number two organisations declare goes first to the one that uses it (the number a trunk presents, or a direct number). One that only lists it in a block of a trunk waits. Between two that use it, or two that only list it, the oldest trunk has it. This replaces "A number two organisations declare goes to the one whose trunk is the oldest" of the entry above.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori or Khaled Ferjani.
- Why: the platform's decision says who has a number, and a number that waits is not handed to the SIP server. A block carries no call by itself, so the number that rings today keeps ringing.
- Scope: `apps/gateway` (`main.ts`, `trunks.ts`, `number-claims.ts`, the store).

## 2026-12-24, [Architecture] The numbers an organisation no longer declares lose their confirmation

- Decision: each change of a trunk or a direct number, once saved, removes the confirmations of the numbers the organisation no longer declares. Another organisation can then be confirmed for them. A number declared again waits for the platform. A refusal stays: a number refused, removed and added again is still refused, until the platform decides otherwise. The platform's decisions are taken in the same turn as these changes.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a confirmation kept for a number nobody declares would keep it from the organisation that has it now.
- Scope: `apps/gateway` (`app.ts`, `number-routes.ts`, `number-claims.ts`, the store). The store reads what the organisation declares in the transaction that removes the confirmations. If that fails after the change, the change stands, an error is logged, and the next change of the trunks or the next start of a Gateway that serves the organisation removes them. The turn is one Gateway's own, as for the trunks.

## 2026-12-24, [Product] Seats give an organisation its SIP domain and its provider, their loss suspends it

- Decision: with `MULTI_TENANT=1`, the Gateway reads the organisation events of the platform (`b2b.organization.updated` with `phoneSeats`, `b2b.organization.deleted`). An organisation that gets seats and has no provider configuration receives the deployment's own, on the SIP domain `<organisation id in lowercase>.<PLATFORM_SIP_DOMAIN>`, and its provider starts. `PLATFORM_SIP_DOMAIN` is a setting of its own, since `SIP_DOMAIN` is the domain of `DEFAULT_TENANT`: without it no organisation is given a domain, and the Gateway says so at start. An organisation that already has a configuration keeps it, domain included. With no seat left, or once deleted, the organisation is suspended: its provider is closed, its SIP domain and its SIP accounts leave the SIP server, a call under way ends by itself, and its configuration, extensions and trunks stay saved. Seats that come back serve it again, and each account is written again at the person's next session. An older event than the last one applied changes nothing. An organisation whose id is no DNS label, or whose domain is longer than 64 characters, is refused and logged.
- Decided by: Quentin Valmori (CTO), 2026-12-24, for seats as the trigger and for the form of the domain. Keeping the configuration and the trunks of a suspended organisation, suspending on deletion, the refusal of an id that is no DNS label, and applying this only with `MULTI_TENANT=1`: default choice made while implementing, not yet confirmed by Quentin Valmori or Khaled Ferjani.
- Why: an organisation gets the phone without a row written by hand, and one that no longer has it keeps no account that registers or calls. Its settings are kept so that getting the seats back is not a new installation.
- Scope: `apps/gateway` (`organisation-phones.ts`, `registry.ts`, `providers.ts`, the store, migration 034), `packages/provider-opensips` (`subscriber.ts`), `packages/provider-sdk`. Not done: the trunks of a suspended organisation stay registered at their operator. Not tested on a SIP server: that a call from the operator to such a trunk is refused.

## 2026-12-24, [Architecture] No trunk is handed over before the numbers in use are confirmed, by a change either

- Decision: with `MULTI_TENANT=1`, a change of a trunk, a direct number or a site first waits for the numbers in use to be confirmed. When that fails, or takes more than five seconds, nothing is changed and the answer is 503 `NUMBERS_NOT_READY`: try again. This replaces "Nothing is held back until this confirmation went through" of an earlier entry.
- When an organisation is handed its trunks for the first time since the start, the organisations with a number or a registration left out because the SIP server still had it for another one are handed theirs again.
- `GET /admin/trunks/status` also says which direct numbers wait for the platform or are refused (`heldDids`), and the direct numbers screen shows it. A range is kept back whole.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the SIP server is never handed a number that waits, and a confirmed number rings after a restart without anyone changing its trunk. An administrator reads why a saved direct number does not ring.
- Scope: `apps/gateway` (`app.ts`, `number-claims.ts`), `apps/web` (`Numbers.tsx`), `packages/telephony-client`, `packages/telephony-types`.

## 2026-12-24, [Product] A work number that rings a member is a number in use

- Decision: when the numbers in use are confirmed, the work number that rings a member counts as used, like the number a trunk presents or a direct number, even when only a block of a trunk has it. Between two organisations that use a number, the oldest trunk still has it, whichever way each uses it: the store does not know which one the SIP server has. A work number that rings nobody (its member has no extension, or several members have it) does not count.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a work number carries the calls of a member, as a direct number does.
- Scope: `apps/gateway` (`work-numbers.ts`, `number-claims.ts`, the store).

## 2026-12-24, [Tech] A trunk can be saved only if it is new

- Decision: `PUT /admin/trunks/:id` with the header `If-None-Match: *` creates a trunk and never replaces one. An existing trunk answers 412 `TRUNK_EXISTS`, and nothing is written. Without the header, a save still replaces the trunk.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a client that reads the trunks before it adds one cannot see another save made at the same moment. The check is made in the organisation's turn, where the trunks are written.
- Scope: `apps/gateway` (`app.ts`). Known limit: the turns are kept in each Gateway, so two Gateways can still each create the trunk at the same moment.

## 2026-12-24, [Architecture] The organisation that saved a registration first keeps it

- Decision: a trunk that registers at its operator with the user name and domain of a trunk another organisation saved is refused when it is saved (409 `REGISTRATION_OTHER_TENANT`), whether a SIP server has that other trunk or not. The comparison ignores case. The answer does not name the other organisation.
- Trunks saved with the same registration before this are not touched: the SIP server still gives it to the one it is handed first.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: an operator gives a registration to one customer. Checked on the SIP server only, the answer depended on which organisation was handed its trunks first.
- Scope: `apps/gateway` (the store: `pg.ts`, `memory.ts`, `registration.ts`).

## 2026-12-24, [Architecture] The addresses of a saved trunk are checked again every minute

- Decision: with `MULTI_TENANT=1`, each Gateway checks the addresses of the saved trunks again every minute, with the check made when a trunk is saved. A trunk refused twice in a row is left out: the SIP server is handed the other trunks of the organisation without it, its direct numbers and its sites. It comes back at the first check that finds its addresses public, or when it is saved with public ones. This replaces "it is only made when the trunk is saved" of "On a shared stack, a trunk only has public addresses".
- This holds for every saved trunk, also one saved before the rule or read from the environment (`TRUNK_DOMAIN`), which no check had refused: on a private address, it is now left out.
- A DNS that does not answer changes nothing: it neither counts as a refusal nor clears one, and a trunk left out stays out. A server written in the trunk that no longer has an address changes nothing either, since the trunk may still call through the others; it is refused only when the trunk is saved. A server named by an SRV record is refused without an address: whoever holds the DNS chooses that name, and the SIP server may find an address for it that the DNS does not give. An address known to be private is refused even when the DNS does not answer for another record of the trunk, when a trunk is saved too.
- When the default trunk is left out, the next one takes its place, for emergency calls too. They then present a number of that trunk, not the number of the caller's site. With no other trunk, no outside call goes out, emergency calls included. `GET /me/emergency-site` no longer gives a site of the trunk left out.
- `GET /admin/trunks/status` gives the trunk in `refused` with the code `TRUNK_ADDRESS`, and the trunks screen says that its address is the problem. The log says it once when the trunk is left out and once when it comes back, and the webhooks tell the trunk `down`, then recovered.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the DNS of a name belongs to whoever wrote it, and can give an internal address after the trunk is saved. One refusal alone can be a wrong answer of the DNS, and would cut the calls of an organisation.
- Scope: `apps/gateway` (`trunk-addresses.ts`, `app.ts`), `apps/web` (the words of the refusal). Known limits: the refusals are kept in memory, so a Gateway that starts hands the trunk over until it has refused it twice. A name that gives a private and a public address in turn may never be refused twice in a row. The SIP server looks the names up itself, and can get another answer than the Gateway between two checks: the firewall of its network stays the protection.

## 2026-12-24, [Tech] A work number that rings nobody is logged with its reason

- Decision: when the trunks of an organisation are handed to the provider, the Gateway logs the work numbers of members it leaves out, with the `tenantId` and the reason:
  - several members have it
  - an administrator gave it a target other than the extension of its member
  - it is the fallback at the operator
  - no trunk covers it
  - its trunk is left out, for its address or because the provider refused it
  - it waits for the platform, or the platform refused it
- A number is logged again only when its reason changes, or after the Gateway restarts. A member without an extension, or disabled, is not logged.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the log says why a member is not called on their work number.
- Scope: `apps/gateway` (`work-numbers.ts`, `app.ts`).

## 2026-12-24, [Architecture] The isolation check runs on both stores, and lists every method

- Decision: `isolation.spec.ts` makes the same calls on `PgStore` and on `MemoryStore`. The run on `MemoryStore` needs no database. This replaces "The isolation check runs on PostgreSQL only".
- A field added to `MemoryStore` is read as rows of organisations, unless the test names it as something else.
- `yarn typecheck` compares the public methods of `PgStore` with the lists of `test/tenant-isolation.ts`, and fails with the name of a method that is in none. The method does not have to be called by a test.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: both stores have the same contract, and a new method gets its isolation call when it is added.
- Scope: `apps/gateway` (`isolation.spec.ts`, `test/tenant-isolation.ts`), and `MemoryStore`: a list of presences removes the expired ones of its organisation only, as `PgStore` does.

## 2026-12-24, [Tech] One answer for a trunk address that is refused

- Decision: `TRUNK_ADDRESS` has one message, `<field>: no public address found for <host>`, whether the address is not public or the name has none. Every name of the trunk is looked up before the answer. The trunks checked again still tell the two apart inside the Gateway: a server that has no address any more does not leave its trunk out.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the person who saves the trunk corrects the same thing in both cases, the host they wrote.
- Scope: `apps/gateway` (`trunk-addresses.ts`), the save of a trunk and `GET /admin/trunks/status`.

## 2026-12-24, [Tech] An organisation event dated after now counts as said now

- Decision: an organisation event whose date is more than a minute after the time it is received is kept with the time it is received, and a warning is logged. A member event already does so.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the events said later about the organisation are still followed.
- Scope: `apps/gateway` (`organisation-phones.ts`).

## 2026-12-24, [Architecture] The Gateway keeps the theme of a member beside their language

- Decision: the theme of the common settings (`light`, `dark` or `auto`) is read from the same message as the language, kept in the same record, and given in `/me`. It goes when the person has none any more, or one Phone does not know.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the person chooses it once, for all the Twake apps.
- Scope: `apps/gateway` (`user-language.ts`, `GET /me`), `packages/telephony-client`. Known limit: as for the language, it is known after the next change of the person's settings.

## 2026-12-24, [Architecture] The trunks of a suspended organisation are not registered, and its numbers answer 480

- Decision: when an organisation is suspended, OpenSIPS removes the registration of each of its trunks at the operator (`reg_disable`). If OpenSIPS does not answer, the event fails and comes back. The registrations stay disabled in the database, whatever writes the trunks meanwhile. When the seats come back, the Gateway writes them enabled and OpenSIPS registers them again.
- A call from the operator to a number of a suspended organisation gets 480. A number nobody has still gets 404.
- The operator's servers stay in `dispatcher` during the suspension, and OpenSIPS still sends them its OPTIONS.
- A call under way goes on until somebody hangs up.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: 404 tells the operator that the number does not exist, and 503 can make it try elsewhere. The servers are kept because OpenSIPS recognises the operator by them, and answers 480 to that operator only.
- Scope: `packages/provider-opensips` (`subscriber.ts`, `trunks.ts`, `events.ts`), `route[trunk_in]` of `docker/opensips/opensips.cfg.tpl`, `apps/gateway` (`providers.ts`). An OpenSIPS on standby has no registration to remove, and its answer is accepted. Without `events.miUrl`, the registrations are only disabled in the database: OpenSIPS stops them at its next reload or restart.

## 2026-12-25, [Architecture] With several organisations, the alerts of the access number go to the platform

- Decision: with `MULTI_TENANT=1`, the two alerts of the access number of the rooms (`meet-calls`, `pin-tries`) go to the Gateway's log and to `twakephone_access_number_alerts_total`. No organisation is named, and none sees them in its administration. With one organisation, they stay in Administration > Alerts.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: these counts cover the callers of all the organisations. The people who run the platform can act on them.
- Scope: `apps/gateway` (`app.ts`, `metrics.ts`, `main.ts`). Without `METRICS_PORT`, only the log has them. With several Gateways, each one logs them, and the one that holds the lease of the provider counts them.

## 2026-12-25, [Architecture] With several organisations, the alerts about all the mailboxes go to the platform

- Decision: the alerts `calls-all` (the calls of all callers to the mailboxes) and `hidden-all` (those of the callers with no number) follow the rule of the access number's: with `MULTI_TENANT=1`, the Gateway's log and metrics only. The alerts about one mailbox (`hidden-calls`, `hidden-hour`) stay with its organisation.
- One counter has the four: `twakephone_platform_alerts_total`, by `param`. It replaces `twakephone_access_number_alerts_total` of the entry above.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: these counts too cover the callers of all the organisations.
- Scope: `apps/gateway` (`app.ts`, `metrics.ts`, `main.ts`).

## 2026-12-25, [Architecture] The platform reads what Phone knows of the members

- Decision: `GET /admin/members` lists, for each member of the organisation, the extension they hold and the extension and work number the platform said last (`said`). The platform's service reads it for the organisation it names (`PLATFORM_TOKEN` and `X-Organization-Id`), the administrators for their own. The owner and administrators of an organisation, who manage its trunks, do not.
- The extension held and the one said are given apart: they differ when the one asked for was refused or the member is disabled, which saying the values again does not change.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the platform's directory says who has which extension, and Phone follows it from the member events. The platform compares the two and says again what differs. Phone reads no directory.
- Scope: `apps/gateway` (`app.ts`). Reading only; the values come back through the member events.

## 2026-12-25, [Architecture] The browser subscriptions of who was deleted go with them

- Decision: `b2b.organization.deleted` removes the browser subscriptions (Web Push) of all the organisation's people, and `b2b.member.deleted` those of the member. An organisation suspended with 0 seats and a disabled member keep theirs.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a suspended organisation can come back, and its people would have to turn the notifications on again. The reconciliation, which removes those of a person without an extension, does not run for a suspended organisation.
- Scope: `apps/gateway` (`organisation-phones.ts`, `member-events.ts`, `push.ts`).

## 2026-12-25, [Architecture] The numbers of a deleted organisation are free for another one

- Decision: at `b2b.organization.deleted`, the trunks and the direct numbers of the organisation stay in the Gateway, and each trunk is marked `freed`. OpenSIPS's database loses them, and the confirmations of the numbers are withdrawn. A refusal stays. An organisation suspended with 0 seats keeps its numbers.
- A freed trunk is not handed to OpenSIPS, and its numbers and registration no longer keep another organisation from having them.
- The Gateway also stops reading and setting the forwards of its lines at the operator. Those already set there stay.
- While the organisation is deleted, saving a trunk is refused (409 `ORGANISATION_DELETED`). With several Gateways, a save that passed this check just before the deletion can still be written after the mark: that trunk keeps its numbers, and no other organisation loses any.
- If the organisation comes back, an administrator saves each trunk again, which removes the mark. Its numbers then wait for a new confirmation. What another organisation took meanwhile is refused by the checks that exist already.
- Order at the deletion: the registrations end, the trunks are marked, OpenSIPS drops the trunks, the confirmations go. If OpenSIPS does not answer, the event fails and comes back, and no other organisation has the numbers before it is done.
- After the deletion, a call from the operator to one of these numbers no longer gets 480: the number is nobody's until another organisation has it.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: an operator can give a number of a deleted organisation to another customer. The mark, rather than the date of the deletion, makes the return a choice of the administrator: nothing registers at the operator before they have looked at the trunk.
- Scope: `packages/telephony-types` (`Trunk.freed`), `packages/provider-sdk` (`forget`), `packages/provider-opensips` (`trunks.ts`, `events.ts`), `apps/gateway` (`organisation-phones.ts`, `providers.ts`, `registry.ts`, `operator.ts`, `app.ts`, the store). No table or column changes. Without `events.miUrl`, OpenSIPS drops the trunks at its next reload or restart, and their numbers are free before that. The trunks of organisations deleted before this change are not freed.

## 2026-12-25, [Architecture] A deletion waits for the operator's answer to the un-REGISTER

- Decision: at `b2b.organization.deleted`, OpenSIPS reloads its trunks only once the un-REGISTER of each trunk of the organisation is over. The Gateway asks for the state of each one (MI `reg_list`), for 10 s in all.
- After 10 s the deletion goes on, and the log names the organisation and the trunks. The registration then stays at the operator until it expires.
- During the wait, the organisation's rows are still in OpenSIPS's database, so another organisation cannot have its numbers or its registration yet. No lock is held. The organisation events that follow wait too.
- An OpenSIPS that does not know the registration, or has no registrations at all (a standby), has nothing to wait for. If it does not answer, the event fails and comes back.
- Limit: another organisation that saves a trunk during the wait reloads the registrations too, which can stop the un-REGISTER (deduced from how the reload works, not tested). The registration then expires by itself. An organisation that has the same user name takes it over when it registers. With another user name, what the operator does with it is not tested.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: `reg_disable` answers before the operator does, and the operator asks for the credentials first. A reload in between drops the exchange. An operator that does not answer at all is given up by OpenSIPS after about 6 s, within the 10 s.
- Scope: `packages/provider-opensips` (`events.ts`, `trunks.ts`), `apps/gateway` (`providers.ts`). A suspension does not reload, so it does not wait.

## 2026-12-25, [Architecture] A deleted organisation's lines at the operator are left alone

- Decision: this extends "The numbers of a deleted organisation are free for another one" above. While an organisation is deleted, its trunks, its direct numbers, its sites and its operator and voicemail settings are read and no longer changed (409 `ORGANISATION_DELETED`).
- The Gateway sends nothing to the operator for the lines of a freed trunk: when the trunk is deleted, when its fallback is removed, and when it is saved again with fewer lines. A line that another trunk of the organisation, not freed, also names is handled as before.
- A removal of forwards owed from before the deletion is let go at the deletion, where the trunks are marked, without a write at the operator, and shown as abandoned. A round does the same for one it still finds.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the operator can give these lines to another customer. The forwards set there before the deletion stay, as the entry above says.
- Scope: `apps/gateway` (`app.ts`, `operator.ts`, `organisation-phones.ts`).

## 2026-12-25, [Architecture] The SIP account of a member follows what the platform said of them

- Decision: with who holds each extension, the Gateway hands the provider the people the platform spoke of (those it keeps a member record of, deleted ones included). The SIP account of such a person goes as soon as they no longer hold the extension, when they were the only holder too, and however many leave at once.
- The two guards of the account removal (nothing on an empty list, nothing past max(10, a quarter of the accounts)) stay for the accounts of people the platform said nothing of: for them a short list can be a listing that answered short.
- The list is read from the store at each reconciliation (a provider that starts, a change of the mappings), so a Gateway that starts after the change reaches the same result as the one that heard the event.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: for a member known by their events, the mapping is what the platform said, not a listing that can be incomplete.
- Scope: `apps/gateway` (`app.ts`, `providers.ts`), `packages/provider-sdk` (`syncExtensions`), `packages/provider-opensips` (`subscriber.ts`, `index.ts`).

## 2026-12-25, [Architecture] The state of a trunk's registration is asked for alone

- Decision: for the state of the trunks, the Gateway asks OpenSIPS for the organisation's own registrations, one MI `reg_list` each, instead of the list of the whole platform.
- When OpenSIPS answers something that is not JSON, the log names the request and the size of the answer, never its content. The request fails at once if it is the only one waiting, otherwise at its time-out.
- Limit: `ds_list` has no such filter in OpenSIPS 3.6. The state of the trunks is unavailable for everyone past about 300 servers on the platform (measured: 308 with one address each).
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: an MI answer over UDP holds 65,457 bytes, fixed when OpenSIPS is compiled. The whole list stops at 190 registrations (measured), for all the organisations at once.
- Scope: `packages/provider-opensips` (`events.ts`, `trunks.ts`, `index.ts`).

## 2026-12-25, [Architecture] A member the platform deleted or disabled is refused, whatever their token says

- Decision: every route that authenticates a person answers 403 `MEMBER_INACTIVE` to someone whose member record says deleted or disabled, an administrator of `ADMIN_USERS` too. Their open event stream is closed at its next check (30 s at most), and a WebSocket ticket taken just before opens nothing.
- Someone the Gateway has no member record of is let in as before, and a member enabled again is let in again. The platform's own service (`PLATFORM_TOKEN`) is not a member and is not concerned.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a token stays valid until it expires, and what the platform said of the member is already in the store of every replica.
- Scope: `apps/gateway` (`app.ts`).

## 2026-12-25, [Product] What a member who is deleted or disabled keeps

- Decision: this says what the entries above leave unsaid. Nothing here is new behaviour.
- "Neither name nor numbers" in "What the platform said of a member is kept, dated, and outlives them" speaks of the member record (`member:<uuid>`) only, not of the call history or the chosen presence.
- A call under way goes on until somebody hangs up: the account and the windows go, the call is not ended.
- The forwards of a member who is disabled go with their extension and do not come back when they are enabled again. Their chosen presence does.
- Webhooks belong to the organisation: those an administrator created stay after that administrator is deleted.
- A group keeps the extension among its members: it rings whoever holds the extension next.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: written down so that each of these is a choice somebody can change, not a surprise.
- Scope: `apps/gateway`, `packages/provider-opensips`.

## 2026-12-25, [Architecture] The events and the history of a call carry its ring group

- Decision: a call that rings someone through a ring group carries `group` (number and name) in their events and in their history, never in those of the caller. The provider gives the number, the Gateway adds the name. The SIP messages do not change.
- The history keeps the name the group had at the time of the call. A group renamed or deleted later changes nothing in it.
- A page that opens while a group rings (from the notification) is told `call.ringing` again after `stream.ready`.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: OpenSIPS already names the group in its events, and the page knows its call by the same Call-ID.
- Scope: `packages/telephony-types` (`Call.group`, which replaces the `group` of `call.wake`), `packages/provider-opensips` (`tracker.ts`), `apps/gateway` (`app.ts`, `history.ts`, migration `035`).
- Limit: calls recorded before the migration have no group. A call that OpenSIPS still has when the Gateway restarts loses its group. When the groups cannot be read, the number shows alone.

## 2026-12-25, [Architecture] The phones OpenSIPS holds are read one extension at a time

- Decision: at each start and after each restart of OpenSIPS, the Gateway asks for the phones of an organisation one extension at a time (MI `ul_show_contact`). Each answer is taken in as it comes, so an event that arrives later wins.
- At most 8 organisations read their phones at the same time.
- When the database does not give the extensions, the Gateway asks for the whole list (`ul_dump`) and says so in the log. That works as long as the list fits in one answer.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: an MI answer over UDP holds 65,457 bytes, and `ul_dump` lists the phones of the whole platform. Past about a hundred organisations starting together, the MI loses requests.
- Not chosen: MI over HTTP, which shares its listener with the metrics and has no authentication.
- Scope: `packages/provider-opensips` (`state-reader.ts`, `index.ts`, `tracker.ts`, `subscriber.ts`), `apps/gateway` (`providers.ts`).

## 2026-12-25, [Architecture] The calls OpenSIPS follows are read one at a time, once for all the organisations

- Decision: at each start and after each restart of OpenSIPS, the calls in progress are asked for one at a time (MI `dlg_list_ctx` with an index), first to last and then last to first.
- A call known before and not seen in the reading is asked for by its Call-ID before it is ended.
- One reading serves all the organisations waiting for it, and each takes in its own calls only. An organisation that asks during a reading waits for the next one, and one that fails or closes does not fail the others.
- A call whose answer is too long is left out with a line in the log. The organisation stays `CONNECTED`, and the next event of that call makes it known.
- Limit: a call takes about 15,000 bytes with a browser on each side, 59,422 with 150 more ICE candidates a side, and no longer fits with 250.
- Limit: the servers of the trunks are still read in one answer (`ds_list`), up to 308 on the platform, about 150 trunks of two servers.
- Way out, when a platform comes near it: the Gateway raises an event with the number of a set, and an `event_route` of OpenSIPS answers with `ds_count` for that set alone.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: `dlg_list` lists the calls of the whole platform in one answer of 65,457 bytes at most. Reading in one direction missed 21 calls in 6 rounds while others started and ended; reading in both missed none.
- Measured with 300 calls in progress, all organisations starting together: 10 of 1,000 extensions in 0.3 s, 200 of 50 in 0.5 s, 400 of 20 in 3.7 s (some requests got no answer and were sent again). With one reading of the calls for each organisation, 400 took 35 s.
- Scope: `packages/provider-opensips` (`state-reader.ts`, `index.ts`, `events.ts`).

## 2026-12-25, [Product] What came of a confirmation, part by part

- Decision: each release of the mailboxes held back is recorded with a `result`: for each part it named (`park`, `remove`), how many mailboxes were set aside or removed, and the reason when it is not all of them: `changed` (their number is no longer the one confirmed), `refused` (the voicemail server refused some), `replaced` (another confirmation came before this one was read).
- A part named and absent from `result` is not known. This is the case of the records made before this decision, and of a round that stopped half-way. It is never shown as done.
- `applied` keeps its meaning: one part at least was let go. A confirmation still applies only to the numbers it named.
- While the voicemail server fails, `GET /api/v1/admin/voicemail` says `waitingFor: "voicemail-server"` on the release asked, on every Gateway. A round that failed before it changed anything no longer counts as `interrupted`.
- `heldBack.graceDays` gives `VOICEMAIL_GRACE_DAYS`. With 0, the effect of a set-aside promises no time to come back, and says that a removal of too many mailboxes waits for another confirmation. That second confirmation stays: the first one was given for mailboxes set aside with their messages.
- With 0 days, a mailbox without a message left is removed at once when there are not too many of them (two, or half of the mailboxes reached). The platform chose that setting. Those with messages wait until the retention period has emptied them.
- `heldBack.removeWithMessages` says whether the removals held back can still contain messages: only when no retention period deletes them (`VOICEMAIL_RETENTION_DAYS=0`).
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a removal cannot be undone, so an administrator must be able to tell what their confirmation did.
- Scope: `packages/provider-sdk`, `packages/provider-wazo`, `apps/gateway` (`app.ts`), `docker/README.md`.

## 2026-12-25, [Architecture] The Gateway says when the phone of an organisation is suspended

- Decision: while an organisation is suspended no call is possible, emergency numbers included, and the app says it is suspended.
- Decided by: Quentin Valmori (CTO), 2026-12-25, for the line above only. What follows is a default choice made while implementing, not yet confirmed by Quentin Valmori.
- `GET /me` carries `phone: "suspended"` while the provider record of the organisation is suspended. It reads the stored record each time, not what this Gateway has followed: the record is written before any Gateway follows it, so the answer is the same whichever Gateway gives it. A deleted organisation is not this case: `/me` says nothing of its phone.
- Every open page of the organisation gets the event `phone.changed`, with no payload, when its provider stops or starts on the Gateway the page is connected to. The page then reads `/me` again.
- Why: the refusal `Twake-Call-Refused: not-served` only comes when somebody places a call, and a refused registration looks the same as any other trouble. Neither tells a page that the phone is back.
- Limit: while suspended, the history stays readable, and the reads that go through the provider (`/voicemails`, `/me/forwarding`, `/me/presence`, `/capabilities`) answer 404 as they did.
- Scope: `packages/telephony-types` (`phone.changed`), `apps/gateway` (`app.ts`).

## 2026-12-25, [Architecture] A provider stored and not started yet is an outage, not an absence

- Decision: when the stored record gives an organisation a provider that this Gateway has not started yet, what needs the provider answers 503 `PROVIDER_NOT_STARTED`. The settings, the dialer and the softphone ask again by themselves, as after any outage. An administration page shows the error.
- 404 stays for an organisation without a provider, suspended or deleted, and for a provider of a type this Gateway cannot build.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: with several Gateways, one applies the event that gives the seats and the others follow the stored record on their next round. In between, a page told that the phone is back could be answered 404 by another Gateway. A 404 is final for the app: the settings of the phone stayed out until a reload.
- Limit: the changes to the trunks and the numbers are stored without waiting for the provider, as they were, and the actions on a conference still answer 501 in between.
- Scope: `apps/gateway` (`app.ts`, `registry.ts`).

## 2026-12-25, [Product] What a deleted member left is erased after a delay

- Decision: `MEMBER_ERASURE_DAYS` days (30 by default, 0 for the next round) after the platform deleted a member, the Gateway erases their call history, chosen presence, conferences, site membership, SIP secret, and what the webhook deliveries kept of them.
- The delay counts from the deletion the platform said (`at.account` of the member record). A disabled member keeps everything. One created again within the delay finds everything, and a later deletion starts a new count.
- The members of a deleted organisation count from its deletion. A suspended organisation loses nothing.
- No count starts before the first round of a Gateway that has the setting (kept once per organisation, operator state `member-erasure`): an upgrade erases nothing by itself, and an administrator can set the delay first.
- The check that the member is still deleted and the erasure are one transaction. The member record gets `erased` last, so a round that stopped goes on at the next one.
- A conference under way is not cut: it goes at a later round, and the member is marked erased only then.
- Kept: the member record, the supervision log, the number decisions, the alerts, and the operator's call records, which hold no number. The entries of the people they called are those people's.
- Voicemail messages and their transcriptions follow `VOICEMAIL_RETENTION_DAYS`, recordings `RECORDING_RETENTION_DAYS`.
- The round is the hourly one that purges the alerts, on one Gateway at a time, 20 members at most a round, the oldest deletion first.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a deleted member cannot ask for their own erasure any more, and a deletion made by mistake must be undoable for a while.
- Scope: `apps/gateway` (`member-erasure.ts`, `store`, `app.ts`, `main.ts`), `docs/CONFIGURATION.md`.

## 2026-12-25, [Architecture] A member an erasure round could not finish goes after the others

- Decision: the 20 members of a round are taken among all the organisations together. Those a round of this Gateway could not finish (a failure, a room still under way) come after the others at its next rounds, the oldest deletion first within each group.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: twenty members whose erasure never ends would otherwise take every round, and nobody else would be erased.
- Limit: each Gateway remembers them in memory. After a restart, or on another Gateway, they are tried first once more.
- Scope: `apps/gateway` (`member-erasure.ts`).

## 2026-12-25, [Architecture] On a shared platform, the voicemail server of an organisation is set by the platform's service

- Decision: with `MULTI_TENANT=1`, `PUT` and `DELETE /api/v1/admin/voicemail/config` take the platform's service only (`PLATFORM_TOKEN` and `X-Organization-Id`), for the organisation it names. The administrators of the organisation read the configuration, and get 403 `PLATFORM_SETTING` when they write it. Without `MULTI_TENANT`, the administrators set it as before. The operator's configuration stays with the administrators: it names one of three known endpoints, never an address.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the voicemail server is an address the Gateway calls from inside the platform. On a shared platform, which servers it calls is the deployment's choice.
- Scope: `apps/gateway` (`app.ts`), `docs/CONFIGURATION.md`.

## 2026-12-25, [Architecture] OpenSIPS's shared memory has a size, and half of it is kept for the calls in progress

- Decision: `OPENSIPS_SHM_MB` sizes the shared memory of OpenSIPS, 128 MB by default. Past half of it a new call is refused with 503 and `Twake-Call-Refused: overloaded`. The requests of the calls in progress and the registrations are not refused.
- An INVITE that belongs to a call already accepted is refused past 70 % only: one that Wazo or LiveKit SIP sends on its own socket (the members of a queue, a conference), and the end of an attended transfer, when OpenSIPS knows the call it replaces. A room or a click-to-call that starts a new call has this limit too: their sockets do not tell the two apart before the grant is read.
- An emergency call is refused past 90 % only, with `Twake-Call-Refused: emergency` (the caller is told to use another phone) and a log line for each one.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why half: a call takes about 24 KB once established, and about twice that for some seconds while it starts or ends. With half of the memory free, every call can end at the same moment.
- Measured with 32 MB, 50 organisations and 200 phones, 40 calls at a time being placed, ended and renegotiated for 40 to 60 s after the first refusal: with the limit at 50 % every hang-up was served and the memory peaked at 69 %, at 60 % every hang-up was served with a peak of 81 %. With every new call let in up to 70 % or 80 %, too little room was left to serve them all.
- Measured the same way with 128 MB and the limit at 50 %: 1,220 calls answered at the first refusal, a peak of 62 %, every hang-up served, 130 MB for the container.
- Measured for the container: about 50 MB more than the shared memory in use. The documentation advises a limit of `OPENSIPS_SHM_MB` plus 100 MB.
- A limit is passed when five readings over 8 ms all say so: while another process takes or gives back memory, OpenSIPS counts the whole free block as used, and two readings in a row did refuse a call on a nearly empty memory. Only a reading past the limit makes a call wait for the others. Once a call is refused, the new calls of the same second are read without the wait.
- Limit: about 2,400 established calls with 128 MB. This is calculated from the size of a call, not measured.
- Scope: `docker/opensips`, `docker/docker-compose.sip.yml`, `docker/pilot`, `packages/softphone` (the reason `overloaded`), `apps/web` (its message).

## 2026-12-25, [Architecture] The "do not disturb" of the common settings is followed when the deployment says so

- Decision: with `PLATFORM_DO_NOT_DISTURB=1` (and `USER_SETTINGS_EXCHANGE`), the `do_not_disturb` of `user.settings.updated` is the member's in Phone. On, they go to "do not disturb" until its date, over any other status, with their own message; off, only one the settings had turned on ends, and they are available. A date already past is off. The field absent changes nothing.
- Every message carries all the settings, so the value is acted on only when it differs from the last one read for the member and its version is higher. That last value and the nickname are kept with the language of the member.
- The change is made as `PUT /me/presence` makes it: in the organisation's turn, the provider first. It goes to each member who has the email, in every organisation; a member deleted or disabled is skipped. One the provider refuses is logged and not tried again.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: one status for the person across the apps of the platform, without changing anything for a deployment that does not ask for it.
- Scope: `apps/gateway` (`user-language.ts`, `app.ts`, `main.ts`), `docs/CONFIGURATION.md`.

## 2026-12-25, [Architecture] A "do not disturb" chosen in Phone is sent to the common settings

- Decision: with `PLATFORM_DO_NOT_DISTURB=1`, a member who turns "do not disturb" on or off with `PUT /me/presence` has it sent as `user.settings.update` on the settings exchange: their nickname, the version after the last settings read for them, and `do_not_disturb` alone. Nothing was ever read for them: nothing is sent. An end is sent only when the last value known was on; an absence is not a "do not disturb". The end of its time sends nothing.
- The answer never waits for the broker, and a failure to send leaves Phone's status as chosen.
- The common settings tell nobody when they refuse a version. So the change sent is kept with the member's language until settings of its version or above arrive. They hold its value: taken. They hold the value from before it: not taken, sent again at the next version, three times in all. They hold another: chosen elsewhere since, which wins and is applied. Older settings are not acted on meanwhile.
- A value read from the settings is never sent back, and the settings that answer Phone's own change change nothing.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the status chosen in Phone is the person's in the other apps too.
- Limit: when no settings come after a change that was not taken, it is not sent again.
- Limit: a member's record is read and written one at a time within a Gateway, not across Gateways. A choice made on one Gateway at the same moment as settings read on another can lose the change sent or the newer settings, until the next message for that member.
- Scope: `apps/gateway` (`user-language.ts`, `app.ts`, `main.ts`), `docs/CONFIGURATION.md`.
