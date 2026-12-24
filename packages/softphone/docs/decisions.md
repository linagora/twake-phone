# Decisions

Decisions taken on @twake/softphone, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-24, [Architecture] The softphone asks again for ICE servers whose credentials end

- Decision: when the media session says how long its ICE servers' credentials last (`iceServersTtlSec`), the softphone asks the Gateway for the session again at half that time and keeps only the new ICE servers. The registration is not touched. A call placed after the end, when the timer did not run, asks first. When the Gateway does not answer, the credentials in hand are kept and asked again a minute later.
- Decided by: default choice made while implementing the signed TURN credentials (see `apps/gateway/docs/decisions.md`, same date), not yet confirmed by Khaled Ferjani.
- Why: the page stays open longer than a credential lasts, and the session was read once, when the softphone starts.
- Scope: `packages/softphone/src/index.ts`. A call that arrives after the end, on a page that slept through the timer, is answered with the old credentials: its audio fails when the relay is the only way.
