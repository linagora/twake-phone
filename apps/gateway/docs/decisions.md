# Decisions

Decisions taken on @twake/telephony-gateway, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-16, [Infra] Production hygiene of the images and the Gateway

- Decision: Swagger UI (`/docs`) is served in production only when `API_DOCS=1` (read at `buildApp`), and by default elsewhere; the Gateway drains on SIGTERM and SIGINT (`shutdown.ts`: event sockets closed, `app.close()`, exit 0); every base image of `docker/` is pinned by `tag@sha256:digest`; the gateway and web images run under `tini`; OpenSIPS's `mi_fifo` is mode 0600; CI scans the four images with Trivy (HIGH and CRITICAL with a fix fail the build, `.trivyignore` for exceptions); rtpengine stays in user-space mode (`--table=-1`), kernel forwarding (xt_RTPENGINE) is not adopted.
- Decided by: Clément, brief of the infra team (twake-phone-images-prod-readiness), 2026-12-16
- Why: an API explorer in production is attack surface; a rolling update without a drain cuts the event streams; an unpinned base image changes under a build; the MI FIFO needs no other user (the Gateway speaks MI over UDP, the healthcheck only tests that the FIFO exists); kernel forwarding is an infrastructure choice and CPU is sized from a measured call count.
- Scope: `apps/gateway`, `apps/web` (`/healthz`, tini), `docker/` (images, `opensips.cfg.tpl`, README), `.github/workflows/ci.yml`
