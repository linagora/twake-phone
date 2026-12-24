# Decisions

Decisions taken on @twake/telephony-types, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-24, [Architecture] A media session says how long its ICE servers' credentials last

- Decision: `MediaSession` of type `sip-webrtc` has an optional `iceServersTtlSec`, in seconds from the answer. Absent, the credentials do not end.
- Decided by: default choice made while implementing the signed TURN credentials (see `apps/gateway/docs/decisions.md`, same date), not yet confirmed by Khaled Ferjani.
- Why: a duration needs no agreement between the clocks of the browser and of the Gateway.
- Scope: `src/index.ts`.
