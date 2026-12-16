# Decisions

Decisions taken on @twake/telephony-gateway, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-16, [Infra] Metrics on a port of their own, off unless METRICS_PORT is set

- Decision: the Gateway serves Prometheus metrics (`GET /metrics` only, 404 elsewhere) from a second listener on `METRICS_PORT`; unset or empty, nothing listens and nothing is measured. The public application answers 404 on `/metrics`. Metrics are prefixed `twakephone_` and carry no tenant, user, extension, number or call id in a label name or value: HTTP requests by route template and status (one `unmatched` series for unknown paths), WebSocket connections, provider errors, store query duration and errors, calls in progress (a set of call ids kept in memory, shown as a count), and the Node.js defaults. rtpengine's exporter is its own HTTP listener, `RTPENGINE_METRICS_LISTEN` (`--listen-http`), off unless set.
- Decided by: the coordinator of the HA and production work, 2026-12-16 (chantier C of the infra brief).
- Why: a scrape endpoint on the public port would be one proxy rule from the Internet; a port apart is closed by network policy. Per-tenant labels would leak customers and multiply series.
- Scope: `apps/gateway/src/metrics.ts`, `app.ts`, `main.ts`, `docker/rtpengine/entrypoint.sh`, `docs/CONFIGURATION.md`. Known limits: provider errors count `originate` and a lost event stream, not every provider call; a call whose end event is lost stays counted until restart; rtpengine's HTTP listener also accepts its ng control protocol, so `RTPENGINE_METRICS_LISTEN` must be a loopback or private address.
