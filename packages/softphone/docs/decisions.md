# Decisions

Decisions taken on @twake/softphone, oldest first. Append only: a decision that changes gets a new entry that replaces the old one and cites it. Entry format: the `twake-decisions` skill of [linagora/twake-guidelines](https://github.com/linagora/twake-guidelines/blob/main/skills/twake-decisions/SKILL.md).

Categories: UX, UI, Product, Architecture, Infra, Tech.

## 2026-12-24, [Architecture] The softphone asks again for ICE servers whose credentials end

- Decision: when the media session says how long its ICE servers' credentials last (`iceServersTtlSec`), the softphone asks the Gateway for the session again at half that time and keeps only the new ICE servers. The registration is not touched. A call placed after the end, when the timer did not run, asks first. When the Gateway does not answer, the credentials in hand are kept and asked again a minute later.
- Decided by: default choice made while implementing the signed TURN credentials (see `apps/gateway/docs/decisions.md`, same date), not yet confirmed by Khaled Ferjani.
- Why: the page stays open longer than a credential lasts, and the session was read once, when the softphone starts.
- Scope: `packages/softphone/src/index.ts`. A call that arrives after the end, on a page that slept through the timer, is answered with the old credentials: its audio fails when the relay is the only way.

## 2026-12-24, [Architecture] A call is answered with ICE servers read when the person answers

- Decision: a call that rings takes its ICE servers when the person answers, not when it arrives, and one the far end transfers takes them when the transfer comes. Credentials past their end are asked again first, as for a call placed. This closes the limit of "The softphone asks again for ICE servers whose credentials end".
- Decided by: default choice made while implementing, not yet confirmed by Khaled Ferjani.
- Why: a computer that wakes up has not run the timer, and the call that woke the page was answered with credentials the relay refuses.
- Scope: `packages/softphone/src/index.ts`. When the Gateway does not answer, the call is still answered, with the credentials in hand.

## 2026-12-24, [Architecture] A call waits three seconds at most for new ICE servers

- Decision: a call answered, placed or transferred after the end of the credentials waits 3 s at most for the new ones, then goes on with the ones in hand. The question stays open and its answer serves the next call; two calls that wait ask once. This completes "A call is answered with ICE servers read when the person answers", where only a Gateway that refuses was covered.
- Decided by: Crash-- (CTO), 2026-12-24, in review, for the bound. The 3 s: default choice made while implementing, not yet confirmed by Khaled Ferjani.
- Why: the request to the Gateway has no time limit of its own, so a Gateway that neither answers nor refuses left the call ringing after the click. Old credentials still carry the call when the relay is not needed; no answer carries none.
- Scope: `packages/softphone/src/index.ts` (`freshIceServers`). The `getSession` the application gives is left as it is: the softphone bounds its own wait.

## 2026-12-24, [Architecture] A call gathers its ICE candidates for five seconds at most

- Decision: a call placed or answered gathers its ICE candidates for 5 s at most, then goes with the ones found. With none, the call ends and the person reads that the browser found no network for it. This limit starts once the microphone is open, after the 3 s of "A call waits three seconds at most for new ICE servers".
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori (maintainer).
- Why: JsSIP sends a call only when the gathering is over and sets no limit, so a gathering that does not end leaves the person on "call in progress" without anyone called.
- Scope: `packages/softphone/src/index.ts` (`limitGathering`). A relay that answers after 5 s is left out of the call: its audio fails when the relay is the only way.

## 2026-12-25, [Architecture] A call leaves half a second after the first relay address

- Decision: once the browser has a relay address, a call placed or answered waits for the other addresses 500 ms at most, then goes with the ones found. The 5 s of "A call gathers its ICE candidates for five seconds at most" stay the last limit. Without a relay in the ICE servers, only that limit applies.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori (maintainer).
- Why: a relay address is enough to carry the sound, and a browser on a computer with many network addresses spends the whole 5 s on the ones that never answer, so the voice comes that much later.
- Scope: `packages/softphone/src/index.ts` (`limitGathering`). An address found after the 500 ms is not sent: a second relay slower than that is left out of the call. Each browser speaks ICE with rtpengine, not with the other browser: when its direct addresses are the late ones, its side of the call may stay on the relay where it would have reached rtpengine directly, and the TURN server (coturn) then carries the sound of that side.
- Known limit, not changed here: an ICE restart asked while the call is on sends an offer without any address (JsSIP keeps the end of the first wait in mind). The softphone asks for none today.
