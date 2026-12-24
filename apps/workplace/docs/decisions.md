# Decisions

Decisions taken on twake-phone-workplace, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-24, [Architecture] The app has no right to the person's contacts

- Decision: the Workplace app does not ask for `io.cozy.contacts`, and never reads the address book to name a number.
- Decided by: Quentin Valmori, 2026-12-24.
- Why: it asked for the right to every contact of the person to put a name on a few numbers. A search by number in Common Contacts is the planned way to name them.
- Scope: `apps/workplace`, `apps/web`. Until that search exists, a number that is not in the directory shows as a number in the recents, the voicemail and the call panel (ADR 0032).
