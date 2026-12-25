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

## 2026-12-16, [Architecture] OpenSIPS runs active/standby, the registrant on the active one only

- Decision: one OpenSIPS serves at a time; a hot standby starts with `REGISTRANT_ENABLED=0` (no `uac_registrant`, dispatcher/dialplan/uac_auth kept), `usrloc` stays in memory (browsers register again on the one that takes over), dialogs come back from the database (`db_mode 2`); `RTPENGINE_SOCK` takes a list in one set; `OPENSIPS_METRICS_PORT` opens `httpd` and `prometheus` (off by default, private address only). The provider treats an MI "Method not found" (-32601) for `reg_reload` and `reg_list` as "no registrant on this instance": no reload to redo, no registration state.
- Decided by: Clément, 2026-12-16 (brief §B6), written up in ADR 0037.
- Why: JsSIP reconnects and registers again by itself; an active/active pair would need shared registrations and one registrant per trunk.
- Scope: docker/opensips (entrypoint.sh, opensips.cfg.tpl, Dockerfile), index.ts; docs/adr/0037, docs/CONFIGURATION.md.

## 2026-12-23, [Architecture] A call from the operator takes the tenant that has the number called

- Decision: the tenant of a call on the trunk socket is the one that has the number called among its direct numbers, provided one of its own trunks declares the address the call comes from; otherwise 404. The number is the Request-URI's, and the To's only when nobody has that one; the To's first when the Request-URI is the user a trunk of the To's tenant registers. The first number somebody has decides alone. While the database does not answer, the tenant is the one last read for this number; a read that fails without one, of the tenant or of the number's target, is a 503, and the other number is not tried. Replaces "A call from the operator takes the tenant of its trunk" (2026-12-16).
- Decided by: Crash-- (CTO)
- Why: two organisations may have the same operator, hence the same addresses, which then no longer say whose call it is. The number alone is not enough either: a trunk could send calls to another organisation's numbers.
- Scope: route[trunk_in]. Its two queries on `dids` are the only ones without a tenant, since they find it. Known limit: the read is synchronous, on the few processes of the trunk socket (60 s in memory, 10 s for a number of nobody, forgotten when an organisation's trunks or numbers change). The last owner read, kept for when the database does not answer, is forgotten then too: until the number is read again, its calls get 503 during an outage rather than ring its previous owner. The requests of each source are counted there ("The trunk socket counts the requests of each address", below).

## 2026-12-23, [Architecture] An emergency call falls back on the default trunk of its own organisation

- Decision: every 15 s OpenSIPS reads the default trunk of every organisation into its memory (`dt:<tenant>`), with the direct numbers and the sites' numbers on it, each with its own generation per organisation. An emergency call the database cannot route takes that of its caller's organisation, or none.
- Decided by: Crash-- (CTO)
- Why: with one shared default trunk, only one organisation could call the emergency services while the database is down. A generation of its own keeps an organisation's numbers when only its read fails.
- Scope: route[default_trunk], timer_route[default_trunk], route[emergency_fallback]. The trunks of all are one query, 5000 organisations at most (an error in the log past that). The numbers are two queries for each organisation that has a trunk: three failures in a row, or 10 s, end the run, and the next one goes on with the other organisations. Measured with 5000 organisations of 20 extensions: every number read again in 30 s, or in 2 minutes when each query takes 5 ms more; 600 organisations fit in one run then.

## 2026-12-23, [Architecture] Every organisation has its trunks in the same database

- Decision: `trunks` and `dids` are keyed by (tenant_id, id). A trunk keeps its `dispatcher` set, unique in the database, and a new one takes the next of the sequence `trunk_sets`, never the set of a trunk that is gone. A number (direct, or presented by a trunk) or a registration that another organisation has is refused (409). The refusal names the trunk at fault, so when the provider starts, the Gateway hands over the organisation's other trunks without it. `TRUNK_OTHER_TENANT`, which refused all the trunks of a second organisation, is removed. Replaces "Trunks stay one tenant per database for now" (2026-12-16).
- Decided by: Crash-- (CTO)
- Why: the number called says whose call it is, so it can only be one organisation's. Two registrations of one address of record would take each other's calls. OpenSIPS keeps the set of each default trunk in memory: a set given again would send an organisation's emergency call through another's trunk.
- Scope: trunks.ts, subscriber.ts, docker/opensips/{trunk,subscriber}.sql. Known limit: the first organisation to enter a number has it, and gets its calls when its trunk declares the operator's address; nothing here checks that the number is really its own. Where organisations manage their own trunks with the same operator, the platform has to confirm their numbers before their calls are opened.

## 2026-12-24, [Architecture] Each socket of the phones has its address, and the name they are given is its own setting

- Decision: WSS listens on `LISTEN_IP`, WS on `WS_LISTEN_IP` (`LISTEN_IP` by default), UDP on `UDP_LISTEN_IP` (the loopback by default). OpenSIPS announces `SIP_ADVERTISE` (`SIP_DOMAIN` by default), the only one of the two that must resolve.
- Decided by: default choice, not yet confirmed.
- Why: a proxy that ends TLS reaches WS from another machine, and only the user agents of the tests use UDP. The SIP domain of an organisation can be a name without a DNS record.
- Scope: the sockets of the script, entrypoint.sh; docs/CONFIGURATION.md.
## 2026-12-24, [Architecture] A media session carries a TURN credential made for it

- Decision: a provider given a relay (`turn`: its URLs, the shared secret, a life in seconds) adds it to the ICE servers of each session. The user name is `<end, seconds since 1970>:<extension>` and the password its HMAC-SHA1 with the secret, in base64: what coturn checks with `use-auth-secret`.
- Decided by: the brief of the calls POC on dev (main session, 2026-12-24, asked by Khaled Ferjani). The extension in the user name: default choice made while implementing, not yet confirmed by Khaled Ferjani.
- Why: the relay then needs no list of users, and its log names the extension of an allocation.
- Scope: `index.ts` (`turnCredential`, `getSession`). The secret never leaves the Gateway.

## 2026-12-24, [Architecture] The TURN credential of a media session is a default choice, not yet confirmed

- Decision: nothing new. This corrects the "Decided by" of "A media session carries a TURN credential made for it", which named a brief: no person decided it.
- Decided by: default choice made while implementing, not yet confirmed by Khaled Ferjani. This holds for the whole choice: a credential made for each session, signed with the relay's secret, with the extension in the user name.
- Why: a brief is not a person, and an entry that names one reads as confirmed when it is not.
- Scope: this file.

## 2026-12-24, [Architecture] The trunk socket counts the requests of each address

- Decision: an address that sends more than `TRUNK_DENSITY` requests in 2 s to the trunk socket (600 by default) has the next ones dropped until the 2 s end. The addresses that no trunk declares are counted together by /16, which bounds the number of counters. The first one dropped is logged. The count is kept with `cachedb_local`, since `pike` has one density for every socket and the phones' is ten times lower.
- Decided by: default choice made while implementing trunks per organisation (ADR 0036). Not yet confirmed by Quentin Valmori.
- Why: every organisation shares this socket, and each one declares the addresses its calls come from.
- Scope: the top of the main route, entrypoint.sh. An operator that calls every organisation from one address shares one count: raise `TRUNK_DENSITY` past some 100 new calls a second.

## 2026-12-24, [Architecture] The Gateway compares its answered calls with OpenSIPS at each renewal

- Decision: at each renewal of its subscription, the provider asks OpenSIPS for the dialog of each answered call it knows (`dlg_list_ctx`). A call without one twice in a row is over since the first time, and the minutes set aside for it are released.
- Decided by: the brief of the task (main session, 2026-12-24). Not yet confirmed by Quentin Valmori.
- Why: the end of a call comes in one UDP datagram; without it, the call stayed in progress until the next resync.
- Scope: tracker.ts, index.ts, outbound.ts. Two reads, since one alone could be wrong about a call that is changing. Completes ADR 0011.

## 2026-12-24, [Architecture] A room's call and a click-to-call are those of the organisation of their grant

- Decision: OpenSIPS reads the organisation of these calls from the grant the Gateway wrote (`dial_out_grants.tenant_id`), before anything else of the call. Its phones, trunk, rules, limits and CDR follow. A call whose grant is unknown is refused at once (403, `not-granted`).
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: LiveKit SIP and Wazo call the address of a socket, which names no organisation, and extension 101 exists in several.
- Scope: the main route. The grant is still checked and taken in `route[meet_source]`. LiveKit SIP keeps one account for the whole stack. Completes ADR 0018, 0033 and 0036.

## 2026-12-24, [Tech] The BYE of a call just answered waits 20 ms

- Decision: OpenSIPS holds the BYE of a call answered less than 2 seconds ago for 20 ms, before the dialog sees it. On the trunk's socket, five BYEs a second at most wait.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: acc attaches the CDR to the dialog just after the 200 leaves, and another process may handle the BYE meanwhile. The wait holds one SIP process, which is why older calls do not wait. The trunk's socket has two processes for the calls of every organisation.
- Scope: the main route (`docker/opensips/opensips.cfg.tpl`).

## 2026-12-24, [Tech] An eleventh window takes the place of the one refreshed the longest ago

- Decision: OpenSIPS keeps ten windows per person. A new one is always taken: the one whose last registration is the oldest leaves the list. A call it is in goes on, and it is back at its next registration.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a window that closes cannot unregister (its credentials take a second request), so the list fills with closed windows. The modules' own flag, `force-registration`, removes the last of the list in `registrar` and the first in `mid_registrar`: the script removes it for both.
- Scope: the main route (`docker/opensips/opensips.cfg.tpl`).

## 2026-12-25, [Tech] A window leaves the list 30 seconds after its connection closed

- Decision: when the WebSocket of a window closes, OpenSIPS waits 30 seconds, then removes its registration if it is still on that connection. A window that came back meanwhile keeps its registration.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a closed window stays listed for up to 5 minutes otherwise, and calls are sent to it. The softphone waits at most 30 seconds between two attempts to reconnect. One that comes back later registers as a new window, and a call that waits for a window rings it.
- Scope: the main route, `event_route[E_CORE_TCP_DISCONNECT]` and `timer_route[gone]` (`docker/opensips/opensips.cfg.tpl`). Past some 300 closed connections in 30 seconds, the others leave when their registration expires.

## 2026-12-25, [Architecture] The request limit counts each phone

- Decision: on the phones' sockets, a phone that sends more than `PHONE_DENSITY` requests in 2 s (60 by default) has its next ones dropped until the 2 s end. A phone is the address and port its requests come from: its connection. The first one dropped is logged. The count is kept with `cachedb_local`, as the trunk socket's is, and the `pike` module is no longer loaded. `PHONE_DENSITY` replaces `PIKE_DENSITY`.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: behind a proxy every phone comes from the proxy's address, each from a port of its own, and OpenSIPS 3.6 reads neither the handshake's headers nor the PROXY protocol. An office that reconnects at once has one count per phone.
- Scope: the main route, `entrypoint.sh`. The number of counts is the number of connections, which OpenSIPS bounds with `tcp_max_connections` (its default here); how many connections one client address may open is for the proxy in front, which knows that address.

## 2026-12-25, [Architecture] An address can be counted too, where OpenSIPS sees it

- Decision: `PHONE_ADDRESS_DENSITY` counts, by address, the requests that begin something on the phones' sockets (no To tag, CANCEL left out), and drops the next ones past it for the rest of the 2 s. 0 by default: not counted. A deployment where OpenSIPS takes the phones without a proxy sets 2000. Requests of a call in progress (ACK, BYE, re-INVITE) are never counted by address: the calls of an address past its limit go on and end as usual. The cache frees its expired keys every 10 s (`cache_clean_period`).
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: without a proxy nothing else knows the address, and an office behind one address shares it, so the value is far above a phone's 60. Behind a proxy every phone has the proxy's address, so the count stays off there (the test stack and the pilot kit, which has Caddy in front). A pass over the cache locks one bucket at a time, and no key relies on the long period: an expired key is replaced when it is read or counted again.
- Scope: the main route, `entrypoint.sh`.

## 2026-12-25, [Tech] A message of a browser is read in up to 64 pieces

- Decision: `ws_max_msg_chunks` and `wss_max_msg_chunks` are 64, for every message a browser sends (their default is 4). The longest message stays OpenSIPS's own limit, 64 kB: a longer one closes the connection, as before.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a browser lists each address of its computer in the INVITE. Firefox with some 120 addresses sends 16 kB, and the connection closed when that came in more than three pieces: the call was lost and the phone went offline until it reconnected. A slow sender does not hold a process: the socket never blocks, and the process serves its other connections between two pieces.
- Scope: the transport section of `docker/opensips/opensips.cfg.tpl`.

## 2026-12-25, [UX] A window rings only once it is registered

- Decision: a call that comes before a window has registered does not ring it. The caller reads that the person cannot be reached. With call notifications on, the call waits for the window and rings it.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a known limit, kept as it is. The call bar of another application registers 1 to 3 s after that application's page shows it (measured), and the caller is told at once.
- Scope: the main route, `apps/web` (the call bar).

## 2026-12-25, [Architecture] Wazo's Asterisk can be recognised by its network

- Decision: `WAZO_SIP_NETWORK` names the one IPv4 network the requests of Wazo's Asterisk come from. Empty by default: the address of `WAZO_SIP` alone. With a network, that address is still accepted, and a request from any address of OpenSIPS's own machine is refused, whether the network holds it or not. On Asterisk's side, `WAZO_OPENSIPS_NETWORK` names the network of OpenSIPS's requests, in place of its address.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: on Kubernetes a call reaches Wazo by the fixed address of a Service, while Wazo's own requests come from its pod, whose address changes at each restart. The Service's address can still be the source of what Wazo sends within a call. A pod's network is often the whole cluster's, OpenSIPS's pod included, and another service there, a TURN relay for instance, sends from the same address as OpenSIPS. Without a network nothing changes: Wazo may be on OpenSIPS's machine, as on the development stack. The deployment's network rules let only Wazo reach that socket.
- Scope: the sockets of Wazo in the main route and `entrypoint.sh` (`docker/opensips`), `docker/wazo/asterisk/entrypoint.sh`. With `WAZO_LINES`, the address of the lines' socket stays out of `WAZO_OPENSIPS_NETWORK`: Asterisk would take a line's requests for OpenSIPS's.
