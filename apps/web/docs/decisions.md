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

## 2026-12-17, [Infra] The SIP e2e leaves the pull request path

- Decision: on a pull request, CI runs the build, lint, typecheck, unit tests, `e2e:web`, the Workplace shell e2e and the pilot kit; `e2e:sip` (Chromium, Firefox, Edge) and `trunk.sip.mjs` run on main, every night (02:00 UTC), on demand, and on a pull request labelled `e2e-sip` (adding the label runs that job alone).
- Decided by: Clément, in the orchestrator session, 2026-12-17
- Why: a CI run took about 70 min: 10 to 35 min waiting for a runner of the organisation, then 30 to 35 min for the SIP job in Chromium. The PR path now runs in about 6 min. Cost accepted: a SIP regression can be seen only after the merge, on main or at night.
- Scope: `.github/workflows/ci.yml`, `README.md`, `docs/TESTS.md`

## 2026-12-23, [Architecture] The home page shows Twake Contacts, and a click on call there calls

- Decision: where `CONTACTS_URL` is set, the home page frames that page of Twake Contacts in place of the Gateway's directory. A call asked there is placed at once (the extension first, else the first number that can be called); during a call, with the phone not connected, or without a click of the person just before, it only fills the keypad. It is taken from that frame, at the origin of `CONTACTS_URL`, and from nobody else.
- Decided by: rezk2ll (platform team), design of the platform integration (linagora/twake-adr#18), 2026-12-23
- Why: the contacts of a person live in Twake Contacts, and a click on call is already a choice to call. `CONTACTS_URL` is apart from `FRAME_ANCESTORS`: a page that may frame the app can fill the keypad (ADR 0031), not place a call.
- Scope: `apps/web`
