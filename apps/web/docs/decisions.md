# Decisions

Decisions taken on @twake/phone-web, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-11, [Tech] The tests run on jsdom 31

- Decision: the DOM tests run on jsdom 31 (`^31.2.0`), no longer pinned to jsdom 26.
- Decided by: Crash-- (CTO), message to the orchestrator session, 2026-12-11
- Why: jsdom 31 no longer carries the selector engines that dominated the cost of Testing Library queries on jsdom 26.
- Scope: `apps/web`, `packages/phone-link` (the spec files with `@vitest-environment jsdom`).
