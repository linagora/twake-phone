# Decisions

Decisions taken on @twake/phone-web, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-11, [Tech] The tests run on jsdom 31

- Decision: the DOM tests run on jsdom 31 (`^31.2.0`), no longer pinned to jsdom 26.
- Decided by: Crash-- (CTO), message to the orchestrator session, 2026-12-11
- Why: jsdom 31 no longer carries the selector engines that dominated the cost of Testing Library queries on jsdom 26.
- Scope: `apps/web`, `packages/phone-link` (the spec files with `@vitest-environment jsdom`).

## 2026-12-16, [Infra] The web server answers /healthz and runs under tini

- Decision: `apps/web/server` answers `GET /healthz` with 200 `ok` (text/plain), outside the page, its CSP nonce and `config.json`; the image runs `node` under `tini`, and its base image is pinned by digest.
- Decided by: Clément, brief of the infra team (twake-phone-images-prod-readiness), 2026-12-16
- Why: an orchestrator probe must not render the app; PID 1 must forward SIGTERM and reap children. Rest of the production-hygiene decision: `apps/gateway/docs/decisions.md`, same date.
- Scope: `apps/web/server`, `docker/Dockerfile.web`
