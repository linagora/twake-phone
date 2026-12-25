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

## 2026-12-24, [UX] The app signs in by itself, through the session at the identity provider

- Decision: the app signs in with `@linagora/twake-oidc`. It reuses the session at the identity provider without a click, else goes to its page; framed, it shows a button that opens a popup. The tokens stay in memory and are renewed the same way, before they expire or when the Gateway answers 401. When only the person can sign in again, or when they sign out in another window, a call in progress ends first (known limit: a call that begins while the page is already leaving for the identity provider is cut). The app and the identity provider must be on the same site. `OIDC_PROMPT` and `OIDC_RESOURCE` go away: the provider must issue a token the Gateway accepts without a resource indicator (RFC 8707), and the web server warns when one of them is still set.
- Decided by: rezk2ll (platform team), request that the app sign in as the other Twake apps do, 2026-12-24
- Why: a person signed in to Twake is signed in to every app of it. No refresh token, hence no consent page for `offline_access`, and no token in the browser's storage.
- Scope: `apps/web`, `packages/telephony-client`

## 2026-12-24, [UI] The app has the top bar of the Twake apps

- Decision: the header is `@linagora/twake-bar`, with the extension and the state of the phone beside the account; signing out is in the account menu. Framed, the app shows no bar: the page around it has one. The bar has no home button and no menu of apps, which need the person's Twake platform. The icon and the text logo in `public/` are provisional.
- Decided by: rezk2ll (platform team), request that the app look like the other Twake apps, 2026-12-24
- Why: a person moves between the Twake apps, and finds their account at the same place in each.
- Scope: `apps/web`

## 2026-12-24, [UI] The page takes the height of the window, and its content scrolls inside

- Decision: the content is a card as high as the window, under the top bar, and scrolls inside it (`ds/AppFrame`). Recents and Voicemail show twake-mui's `Empty`, with the page's icon, when there is nothing to list.
- Decided by: rezk2ll (platform team), request that the app look like the other Twake apps, 2026-12-24
- Why: the bar, the menu and a call in progress stay in view on a long list, as in the other Twake apps.
- Scope: `apps/web`

## 2026-12-24, [UI] The top bar shows the person's Twake Workplace

- Decision: when the identity provider names the person's workplace (`workplaceFqdn`), the top bar shows its home button, its apps and its account menu, through `@linagora/twake-sdk`, which exchanges the id token for a token of the platform. Without a workplace, or when the platform refuses or does not answer within 5 s, the bar keeps the account menu of the app; the platform is asked again at each renewal of the sign-in. The bar has links that leave the page, so during a call the browser asks before leaving it. `PLATFORM_ORIGINS` lists the workplaces: the policy of the page allows them, and the id token goes to no other. Replaces, for these people, the bar without home button nor menu of apps of "The app has the top bar of the Twake apps" (same date).
- Decided by: rezk2ll (platform team), request that the app look like the other Twake apps, 2026-12-24
- Why: a person goes from one Twake app to another from the bar. The phone works the same without the platform, on a deployment that has none.
- Scope: `apps/web`, `apps/workplace/manifest.webapp` (the shortcuts of the Home, which the menu of apps lists)

## 2026-12-24, [UX] In the Workplace, the page around the app goes to sign in

- Decision: framed, when the identity provider needs the person, the app tells the page around it (`twake-embed:login-required`). The Workplace app then opens Twake Phone in the whole page, with its own address in `?workplace=`; Twake Phone signs the person in and goes back there. It goes back only to a workplace that `PLATFORM_ORIGINS` lists, since any site can write that address. The Workplace app does it once per five minutes and per tab. The button and its popup stay, for a frame that asks again too soon or a page around it that does nothing. Replaces "framed, it shows a button that opens a popup" of "The app signs in by itself, through the session at the identity provider" (same date).
- Decided by: rezk2ll (platform team), request that the app sign in without a click, 2026-12-24
- Why: the other Twake apps are whole pages and go to the identity provider by themselves. A call in progress still ends first.
- Scope: `apps/web`, `apps/workplace`

## 2026-12-24, [Architecture] The deployment names the Workplace app that frames the phone

- Decision: `WORKPLACE_APP_ORIGINS` names the origins of the Workplace app (`https://*-phone.example.org`, where `*` is a part of one name). Only that app is told the calls under way, gives orders on them and numbers to dial, and gets the person back after a sign-in. Without the variable, every page of `FRAME_ANCESTORS` and `PLATFORM_ORIGINS` does, as before, and the server warns of it when it starts.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori, who has to decide what the app does without the variable.
- Why: all the apps of a workplace share one domain, and a CSP source cannot name one app of every workplace. The page checks what the policy cannot say.
- Scope: `apps/web`. Another app of the platform can still frame the phone: it learns that a sign-in is needed, and can open the keypad on a number with a `?dial=` link, which calls nobody.

## 2026-12-24, [Product] Twake Workplace opens Twake Phone at its own address

- Decision: the app of the registry is a manifest (`manifest/manifest.webapp`) with `standalone: true`: the menu of apps opens the address of `phone.embedded-app-url` in the whole page, the same for everyone. A `web-vX.Y.Z` tag publishes it. The Workplace app that frames the phone (ADR 0032) is to be removed.
- Decided by: Crash-- (CTO), 2026-12-24
- Why: one address for everyone and no frame, as for Twake Mail, Space and Chat.
- Scope: `manifest`, `apps/web`. The platform needs its `apps.enable-standalone-apps` flag; without it, the menu of apps opens the address of the app on the person's workplace, which is empty.

## 2026-12-24, [Product] The Workplace app that framed the phone is removed

- Decision: `apps/workplace`, its `CALL` intent and its calls widget go away, with `packages/phone-widget` and `packages/phone-link`. Twake Phone no longer exchanges messages with a page around it: `WORKPLACE_APP_ORIGINS` does nothing, and the web server says so when it is still set. `FRAME_ANCESTORS` stays, for nobody by default: framed, the app has its own top bar, and signs in with a button that opens a popup. A widget may come back later, served by `apps/web`. Replaces "In the Workplace, the page around the app goes to sign in" and "The deployment names the Workplace app that frames the phone", and "Framed, the app shows no bar" of "The app has the top bar of the Twake apps" (all same date).
- Decided by: Crash-- (CTO), 2026-12-24
- Why: Twake Workplace opens the phone at its own address, so nothing frames it.
- Scope: `apps/web`, `packages`, `.github/workflows/ci.yml`. Another app opens the phone on a number with a `?dial=` link (ADR 0031), which calls nobody. The rule of the log removed with `apps/workplace` stays (Quentin Valmori, 2026-12-24): the phone does not ask for `io.cozy.contacts` nor reads the address book to name a number; until Common Contacts has a search by number, a number that is not in the directory shows as a number.

## 2026-12-24, [UI] The home page has the look of a phone

- Decision: Twake Contacts and the keypad are two bordered panels, as on the home pages of Twake Tasks and Twake Space. The keys are round, the call button is a green icon under them, and on a narrow screen the keypad comes before the contacts.
- Decided by: rezk2ll (platform team), 2026-12-24, for the look of Twake Chat, Tasks and Space. The details: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the same look as the other Twake apps.
- Scope: `apps/web` (`ds/Keypad`, `ds/Panel`, `ds/CallButton`, `pages/Dialer.tsx`, `pages/Phone.tsx`)

## 2026-12-24, [UI] The calls are in a window over the page

- Decision: the calls show in one dark window, which the person drags by its header or moves with the arrow keys, and opens over the whole page. The browser keeps its place. A ringing call comes first, and with several calls each one takes a line instead of a picture. Escape reduces the window and never hangs up.
- Decided by: rezk2ll (platform team), 2026-12-24, for a floating call that can be dragged and the look of the calls of Twake Chat. The details: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the page stays usable during a call.
- Scope: `apps/web` (`ds/CallWindow`, `components/CallPanel.tsx`)
## 2026-12-24, [App] One status for the whole app

- Decision: the person's own status is read once and shared by every place that shows it. It follows a change made in another tab, a reconnection, and its own end. The app keeps its own status: where the deployment has no shared settings, nothing changes for the person.
- Decided by: default choice made while implementing, 2026-12-24, not yet confirmed by Quentin Valmori.
- Why: two places reading the status apart can show two answers.
- Scope: `apps/web` (`presence.tsx`, `pages/CallRulesSettings.tsx`)

## 2026-12-24, [UI] Settings are sections between thin lines

- Decision: each group of settings has its title and what it is for on the left, its fields on the right, one above the other on a narrow screen. The person comes first, then what changes their calls, their devices, and the language. The address of the Gateway is a line at the bottom, for support.
- Decided by: rezk2ll (platform team), 2026-12-24, for a lighter look. Default choice made while implementing, not yet confirmed by Quentin Valmori.
- Scope: `apps/web` (`ds/SettingsSection`, `pages/Settings.tsx`, `pages/CallRulesSettings.tsx`, `pages/NotificationSettings.tsx`)
## 2026-12-24, [UI] The status is chosen from the top bar

- Decision: the state of the phone in the top bar opens a menu: available, or "do not disturb" for an hour, until tomorrow morning or without an end. The settings keep the message and any other end, and follow a change made in the bar or in another tab. The trouble of the phone shows before the status.
- Decided by: rezk2ll (platform team), 2026-12-24, for a "do not disturb" at hand. The choices of the menu: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a status three screens away is not used, and one that shows nowhere is forgotten.
- Scope: `apps/web` (`presence.tsx`, `components/StatusMenu.tsx`, `pages/CallRulesSettings.tsx`)
## 2026-12-24, [UI] A person shows with the picture of their Twake Workplace

- Decision: `PersonAvatar` shows the picture the Gateway gives, the initials when there is none or it does not load, and a phone for a number nobody is known to have. The colour comes from the email, so a person keeps it wherever they show. The people searched are the person's contacts in Common Contacts, which the app asks only through the Gateway (`POST /people/search`). In a search, a contact without a number shows, without a call button.
- Decided by: default choice made while implementing, not yet confirmed by Khaled Ferjani.
- Why: the other Twake apps show people that way. The search of Common Contacts needs a shared secret, which cannot be in a browser. A contact left out of a search would look like a contact the person does not have.
- Scope: `apps/web` (`PersonAvatar.tsx`, `usePeopleSearch.ts`). The browser loads a picture only from the origins of `PLATFORM_ORIGINS`.

## 2026-12-24, [UI] The lists show who each call is with

- Decision: Recents and Voicemail show the picture of the person, else their initials, else a phone. In Recents an arrow says whether the call was made, received or missed, and the times line up.
- Decided by: rezk2ll (platform team), 2026-12-24, for the pictures of the contacts and the look of Twake Space and Tasks. The details: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a person is found faster by a picture and a colour than by reading each line.
- Scope: `apps/web` (`pages/Recents.tsx`, `pages/Voicemail.tsx`, `ds/CallIcons`, `ds/HoverActions`, `ds/RowAvatar`)

## 2026-12-24, [App] The top bar of another Twake app frames a page of Twake Phone for the calls

- Decision: Twake Phone serves a page, `/embed/call`, which the top bar of another Twake app frames. The page holds the registration and the audio and draws the call window. A call is answered by a click in that window, never by a message of the app around it. Leaving the app ends the call, and the bar warns before. For this version.
- Decided by: Crash-- (CTO), 2026-12-24. The details (the names of the messages, what the page says and how often, which orders it takes): default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the person's calls follow them in every Twake app, and the app around never gets the microphone, the SIP password nor a way to pick up a call.
- Scope: `apps/web` (`barCalls.tsx`, `ds/CallWindow`, `server`). `BAR_ORIGINS` lists the origins of the bars: they may frame this page and the return of its sign-in, no other page, and the page talks to them only. The page says its calls, the height of its window and how far the person drags it; it takes the orders decline, mute, unmute and hang up. The prop of the bar and its warning are in twake-libs.

## 2026-12-24, [UI] The number field of the dialer finds people

- Decision: where the platform has the search, the field takes a name or a number. Two characters with a letter show the people found in place of the keys. A click calls someone who has an extension; the others are greyed, with their email. Enter in the field goes to the first person who can be called, and calls nobody. Escape or an empty field brings the keys back.
- Decided by: rezk2ll (platform team), 2026-12-24, for the search in the dialer. The details: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: one field is enough to call someone, and Twake Contacts beside it has its own search. Enter alone could call the wrong person while the results change.
- Scope: `apps/web` (`pages/Dialer.tsx`, `components/PeopleResults.tsx`, `ds/ResultList`). On a phone, the field opens the keyboard with letters; the keys on screen stay for digits.

## 2026-12-24, [UI] A call is transferred to someone found by name

- Decision: where the platform has the search, the transfer form takes a name or a number, as the dialer does. A click on someone found writes their extension in the field with their name under it, and transfers nothing: "Transfer now" and "Consult first" stay the two ways to go on. Enter while people are listed goes to the first one. The picture of the call gets smaller while the form is open, and an error scrolls into sight.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a transfer cannot be taken back, so choosing the person and transferring the call are two gestures.
- Scope: `apps/web` (`components/CallPanel.tsx`, `components/PeopleResults.tsx`). Adding a participant to a conference still takes a number.

## 2026-12-24, [UX] The app follows the language of the platform

- Decision: when the Gateway gives the person's language and the app has it, the app shows in it, and the settings no longer offer one. It is kept in the browser, so that the next opening starts in it.
- Decided by: rezk2ll (platform team), 2026-12-24, for an app that keeps its own settings where the common settings are not enabled. The rest: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the contacts and the top bar inside the app follow the platform. A choice of the app alone would leave two languages on one page.
- Scope: `apps/web` (`platformLanguage.tsx`, `pages/Settings.tsx`). A change made in Twake shows at the next opening of the app.

## 2026-12-24, [UI] The transfer form and the dialer share the keys of their search

- Decision: Enter goes to the first person found once the search has answered, and Escape empties the field and brings the focus back to it. In the transfer form, the list is shorter, so that "Transfer now" and "Consult first" stay in sight. Completes "A call is transferred to someone found by name".
- Decided by: Crash-- (CTO), 2026-12-24, in the review of #149, for the shared keys and the list. For the entry it completes: rezk2ll (platform team), 2026-12-24, for finding people by name; the two gestures of a transfer are a choice made while implementing, tested by Crash-- in the same review.
- Why: two fields that look the same and take the same names answer the same keys.
- Scope: `apps/web` (`usePeopleField.ts`, `pages/Dialer.tsx`, `components/CallPanel.tsx`, `ds/ResultList`).

## 2026-12-24, [UI] A call that waits for a consultation is one line, and a person keeps one name and colour

- Decision: during a consultation, the call on hold shows who waits and for how long, without controls: the consultation hands it over or takes it back. The message at the end of a call and the transfer button give the name of a colleague even when the SIP server does not say it. The colour of an avatar comes from the name, else from the email. Replaces the colour of "A person shows with the picture of their Twake Workplace".
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: hanging up the consultation stays in sight in the call window. The top bar takes its colour from the name, so a person has one colour on the page.
- Scope: `apps/web` (`components/CallPanel.tsx`, `components/PersonAvatar.tsx`, `useColleague.ts`).

## 2026-12-24, [UI] A member without an extension is told to ask for one

- Decision: the dialer tells a member without an extension to ask an administrator for one. "Calling is not available on this platform yet" stays for a platform without telephony. The page takes the focus after a change of page, without a ring around it.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the member can act on the first message, not on the second. Nobody reaches the page itself with the keyboard, so a ring there shows nothing useful.
- Scope: `apps/web` (`pages/Dialer.tsx`, `ds/AppFrame/AppFrame.tsx`).

## 2026-12-24, [UX] The list of trunks says which one is refused, and why

- Decision: a trunk the platform refuses says so in the list, in place of its state, with the reason under it: the app's words for that code, else the platform's own message, in English. A trunk whose number the platform has not confirmed yet (`NUMBERS_WAITING`) is waiting, not refused: it says so in plain grey, and that its administrator has nothing to do.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: such a trunk is saved and carries no call. Its administrator can correct a refusal, and can only wait for a confirmation.
- Scope: `apps/web` (`pages/admin/Trunks.tsx`). `GET /admin/trunks/status` gives the list (`refused`).

## 2026-12-24, [Tech] The app reports its errors to Sentry, and offers a feedback form

- Decision: with `SENTRY_DSN`, the app sends the type and the stack of its errors, never their text, the clicks or the console. With `SENTRY_FEEDBACK_ENABLED=true`, "Give us feedback" is an entry of the help of the top bar and opens Sentry's form, through `@linagora/twake-feedback`. Sentry loads apart from the app, which never waits for it.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the other Twake apps offer feedback that way. The text of an error, a click or a console line can hold a name or a number.
- Scope: `apps/web` (`sentry.ts`, `feedback.tsx`, `components/TopBar.tsx`, `server/policy.mjs`)

## 2026-12-24, [UX] A tab older than the build served offers a reload

- Decision: the app shows the dialog of the Twake apps, `@linagora/twake-react-new-version`, when `/version.json` names another build than its own. It shows nothing during a call, and the page of the calls in the top bar of another app never shows it.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: people keep Twake Phone open for days to receive calls. A reload ends a call.
- Scope: `apps/web` (`components/NewVersion.tsx`, `rsbuild.config.ts`, `server/serve.mjs`)

## 2026-12-24, [UX] A call that stops ringing is a missed call

- Decision: when a call stops ringing without an answer, the person called reads "Missed call from" with the name of the caller. "Answered on another phone" stays for a call the SIP server says was taken elsewhere (`Reason: SIP;cause=200`).
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the page and the history now say the same thing of the same call. Known limit: a person who declines in one window reads it in their other windows, because that cancellation carries no reason.
- Scope: `apps/web` (`components/CallPanel.tsx`).

## 2026-12-24, [UX] A call declined in one window reads as declined in all of them

- Decision: when a person declines a call, all their windows read "Call from" with the name of the caller and "declined". Lifts the known limit of "A call that stops ringing is a missed call" (same date). A cancellation without a reason is a decline once the call has rung for 2 seconds; sooner, the call stays a missed one.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: OpenSIPS gives a reason when someone answered, the caller gave up or nobody answered, and none after a decline. It gives none either when the caller gives up before the window first replies, which happens right after the call starts to ring.
- Scope: `apps/web` (`components/CallPanel.tsx`), `packages/softphone`.

## 2026-12-24, [UI] The number field of the dialer shows a long number whole

- Decision: the text of the field gets smaller as the number gets longer, from 22px down to 14px. A `+`, 15 digits and their spaces stay whole on every width; a longer text scrolls to its end. The height of the field does not change. A name typed in the field follows the same rule.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: next to the contacts the field can be 181px wide, and a number has to be read before it is called.
- Scope: `apps/web` (`ds/Keypad`).

## 2026-12-24, [UX] A page follows its organisation losing the phone, and getting it back

- Decision: OpenSIPS refuses a call from a domain it does not serve with `Twake-Call-Refused: not-served`, and the page says "Calling is not available right now". That refusal, or one of the credentials (407), has the page register at once, so it stops saying "Online". The retry of a refused registration does not end: after the first 12, one every 2.5 to 5 minutes, at random so that the pages of an organisation do not come back together. A page opened while the organisation has no phone retries in the same way.
- Decision: an emergency number that does not get through always says to call it from another phone. The page knows it from the number (the list the numbering plan of OpenSIPS uses), whatever refused the call. When nothing can call, the dialer says it as soon as the number is typed.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a page can stay open for days. Without a call, it learns the loss at the next refresh of its registration, at most 5 minutes later. The text of the dialer no longer names the platform, because it is also read by a person whose organisation is suspended (it replaces the text quoted in "A member without an extension is told to ask for one", same date).
- Scope: `packages/softphone`, `apps/web`, `docker/opensips`.

## 2026-12-24, [UI] Open lists on a small screen, one centred column on a large one

- Decision: on a small screen the home page has no frame around the keypad and the contacts, the top bar shows the status without the name and the extension, and a row of the recent calls has no icon of its own (a touch on it calls back). On a large screen the recent calls, the voicemail and the settings share one centred column, with the page title at the same place. The filter of the recent calls is the segmented control of the design system, on its own line. A recent call shows the name first, then the direction and the extension under it. The fields are the small ones of the design system (48px).
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: on a narrow screen, a frame inside the page and an icon that repeats what the row does take the room of the names.
- Scope: `apps/web` (`main.tsx`, `components/Layout.tsx`, `components/TopBar.tsx`, `pages/Recents.tsx`, `ds/Panel`, `ds/HoverActions`, `ds/RowAvatar`).

## 2026-12-24, [UI] The forms of the call window take the place of its controls

- Decision: transferring a call or adding a participant shows the form in the place of the controls, as the keypad does. The button that opened it stays, filled, and closes it; hanging up stays too. The controls are four in a row, or three when a participant can be added. On a small screen the call window has the width of the page.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: with the controls and the form one above the other, the window covered most of the page, and the form needed a button of its own to close.
- Scope: `apps/web` (`components/CallPanel.tsx`, `ds/CallButton`, `ds/CallWindow`).

## 2026-12-24, [UI] The app has a dark theme

- Decision: the app takes the theme of the platform when the Gateway gives one, and the settings then offer none. Otherwise the person chooses light, dark or the theme of the system in the settings, kept in the browser. The first opening is light, as in Twake Contacts. The call window is dark in both themes.
- Decided by: rezk2ll (platform team) for a dark theme. The default and the place of the setting: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the other Twake apps have a dark theme, and one choice on the platform applies to all of them.
- Scope: `apps/web` (`theme.ts`, `ds/NativeColors`, `pages/Settings.tsx`, `feedback.tsx`, `sentry.ts`). Replaces the choice to always open in light.

## 2026-12-24, [UI] The dialer shows one alert at a time

- Decision: the dialer shows only the first of these that applies: the emergency number to call from another phone, a link without a valid number, no calling on the platform (or no extension), the progress or the failure of a call, the phone not connected.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: two alerts one above the other push the keypad down, and the emergency one has to be read first.
- Scope: `apps/web` (`pages/Dialer.tsx`).

## 2026-12-24, [UI] The administration has open lists on a small screen, and one kind of row

- Decision: below the `md` width a section of the administration has no card around it, a thin line separates it from the next one. A row has one form: the name, its facts in two columns (what it is, then its value), and the buttons, which go under the text when they do not fit beside it. A value that only says nothing is set is in the secondary color.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: follows "Open lists on a small screen, one centred column on a large one" (same date). With the buttons always beside the facts, a phone left the facts half of its width.
- Scope: `apps/web` (`admin/ui.tsx`, `ds/OpenCard`, `ds/EntityRow`, `pages/admin`).

## 2026-12-24, [UI] The contacts in the home page have the theme of the app

- Decision: the address of the Twake Contacts frame carries `?theme=`, the theme of the app when the frame opens. Twake Contacts uses it when the platform shares no theme. A change of theme while the frame is shown does not load it again.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: follows "The app has a dark theme" (same date). The contacts and the keypad are on the same page.
- Scope: `apps/web` (`components/ContactsFrame.tsx`).

## 2026-12-24, [UI] The trunks, groups, flows and webhooks have the rows of the administration

- Decision: they use the row of "The administration has open lists on a small screen, and one kind of row" (same date). The title of a group or a flow is its number and its name, and the state of a flow follows it. What stops a webhook is a line of text in the error color, no longer a chip.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a group or a flow was one line, cut before its members, and the text of a chip does not wrap.
- Scope: `apps/web` (`pages/admin`).

## 2026-12-24, [UI] The alerts, the people's profiles and the log of a webhook are rows, not tables

- Decision: they use the row of "The administration has open lists on a small screen, and one kind of row" (same date), at every width. An alert has its cause as title. Its extension, its number and its repeats are listed only when it has them.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: these tables scrolled sideways, on a phone for the three of them and on a large screen for the alerts, whose button was then out of view.
- Scope: `apps/web` (`pages/admin/Alerts.tsx`, `pages/admin/Rights.tsx`, `pages/admin/Webhooks.tsx`).

## 2026-12-25, [UI] Supervision has lists, and one title size on every page

- Decision: the calls in progress and the journal of the supervision are lists, as the recordings of the same page: the person first, then the facts on one line, then the buttons. Below the `md` width the title of the dialer has the size of the other page titles. The bottom bar shows a short name for Administration and for the voicemail; a screen reader still gets the full one.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: follows "The administration has open lists on a small screen, and one kind of row" (2026-12-24). A table of five columns scrolls sideways on a phone, and its buttons are out of the screen. With five links in the bottom bar, the last name was cut.
- Scope: `apps/web` (`pages/Supervision.tsx`, `pages/Dialer.tsx`, `ds/Panel`, `components/Layout.tsx`).

## 2026-12-25, [UI] A recent call is never cut

- Decision: the name, the number and what became of a recent call go to the next line when the row is too narrow.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: on a phone the end of the line was cut, which is where a missed call says that it went to the fallback number. The full text showed on hover only, which a touch screen does not have.
- Scope: `apps/web` (`pages/Recents.tsx`).

## 2026-12-25, [UI] French texts fit a phone, and an error is a sentence

- Decision: the translator puts unbreakable spaces before `: ; ? ! »`, after `«` and inside the numbers it receives, so the texts keep ordinary spaces. A failed request says "the server does not answer" or gives the status of the gateway, in the language of the person; a reason the app does not know stays as it came.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: at 360 px a mark or the end of a number could start a line alone, two labels, the last link of the bottom bar and the state of the phone were cut, and the message of the gateway showed in English.
- Scope: `apps/web` (`i18n`, `components/callErrors.ts`, `components/Layout.tsx`, `components/StatusMenu.tsx`, `components/TopBar.tsx`, `pages/Voicemail.tsx`).

## 2026-12-25, [UI] The keyboard stays with the call

- Decision: an incoming call takes no focus. Once a person is in the call window with the keyboard, the focus stays there while calls go on, and returns to what had it before when the last one is over. The keypad and the forms opened with a key take the focus, Escape closes them and gives it back to their button. After a tap the focus stays on the button. Every button and link shows the same ring.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the buttons of a call go with its state, and the browser then puts the focus at the top of the page. On a phone, a field that takes the focus opens the keyboard.
- Scope: `apps/web` (`components/CallPanel.tsx`, `components/useCallFocus.ts`, `ds/CallWindow`, `ds/FocusRing`).

## 2026-12-25, [UI] One word for one thing

- Decision: an extension is "poste" in French, and another device is "un autre appareil" / "another device". "En ligne" and "Hors ligne" say whether the phone is connected; a person who is talking is "en communication" / "on a call". What answers behind the app is "le service de téléphonie" / "the phone service"; the admin pages name the exact component (SIP server, voicemail server) when the administrator has to act on it. "Messagerie vocale" is written in full, except in the bottom bar.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the same thing had several names (server, gateway, platform), and "en ligne" meant both connected and busy.
- Scope: `apps/web` (`i18n/fr.json`, `i18n/en.json`).

## 2026-12-25, [UI] An incoming call is read out

- Decision: who rings is written in a live region that is on the page before any call. "Mute" and "Hold" change their name with their state and have no pressed state; the keypad, transfer and add buttons keep their name and have one.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a screen reader reads what changes in a live region it already knows, and may say nothing for a region that arrives with its words. "Unmute, pressed" says the opposite of what is true.
- Scope: `apps/web` (`components/CallPanel.tsx`, `ds/CallButton`).

## 2026-12-25, [UI] A field's label fits at 360 px

- Decision: the label of a field is short enough to be read whole in the empty field at 360 px, in French and in English. What it adds goes in the help text under the field or in the title of its group.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the label sits in the field while it is empty, and a cut label does not say what to write.
- Scope: `apps/web` (`i18n/fr.json`, `i18n/en.json`): call forwarding, status message, delay of the operator's forward.

## 2026-12-25, [UI] The administration's menu is a select on a small screen

- Decision: below 769 px the nine sections are in one select, labelled as the navigation and showing the current section. From 769 px they are buttons, 44 px high. A section picked in the select opens as a link does (address, back button) and the focus stays on the select.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: at 360 px the buttons took four rows, and one scrolling row would hide most sections. Someone who changes the select with the arrow keys would lose their place if the focus moved to the page.
- Scope: `apps/web` (`ds/SectionNav`, `pages/admin/Admin.tsx`, `components/Layout.tsx`).

## 2026-12-25, [UI] A new item of the administration is added from a button under the list

- Decision: trunks, direct numbers, sites, ring groups, call flows and webhooks show their list alone. "Ajouter", under the list, opens the form with the focus in its first field. Escape or "Annuler" closes it and gives the focus back to the button that opened it ("Ajouter" or "Modifier"). Once saved, the form closes and the item is in the list. Escape does nothing while the form is being sent.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the list is what an administrator comes to read, and an open form under it takes most of a small screen.
- Scope: `apps/web` (`admin/itemForm.tsx`, the six pages in `pages/admin`). Without a trunk, the pages of direct numbers and sites say to add one first and have no button. A new webhook gives the focus to its secret, shown once.

## 2026-12-25, [UI] Escape closes a form of the administration only when nothing in it changed

- Decision: Escape closes the form of a new or an existing item when its fields hold what they held when it opened. Otherwise it does nothing, and "Annuler" gives up the changes. This replaces what the entry on the "Ajouter" button says of Escape.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a trunk has some twenty fields, a password among them, and one key would empty them without a word.
- Scope: `apps/web` (`admin/itemForm.tsx`, the six pages in `pages/admin` that use it).

## 2026-12-25, [UI] The notification of a missed call says when the call came

- Decision: the notification gives the time of the missed call, after its group if it has one. A call of another day also gives its day. The formats are those of "Récents". Without a time in the push, the notification shows the group or the name of the app.
- A call that no longer waits, when nothing says how it ended, reads "Ne sonne plus." ("No longer ringing."). A call answered or taken by a colleague keeps its words.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the push of a missed call can arrive up to twelve hours after the call. "Appel terminé" reads as a call that took place.
- Scope: `apps/web` (`public/sw.js`), `apps/gateway` (`push.ts`, `app.ts`: the field `at` of the push of a missed call). The day is chosen when the notification shows: one left on screen overnight keeps the time alone.

## 2026-12-25, [UI] The two thresholds of a limit carry their name

- Decision: the fields "Alerte" and "Refus" have a visible label, and say "aucun" when they are empty. The default reads "Défaut (alerte : 7200, refus : 14400)", which fits at 360 px.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a placeholder goes away with the first digit, and two bare numbers side by side do not say which one refuses the call.
- Scope: `apps/web` (`pages/admin/Limits.tsx`).

## 2026-12-25, [UI] A call says which group it came through

- Decision: when a phone rings because of a ring group, the ringing window, the call window and "Récents" say so in the words of the notification: "pour Accueil (200)" ("for Accueil (200)"). It follows the number of the caller, on the secondary line. The caller stays the first line.
- A screen reader hears the group after the caller, as a sentence of its own.
- The bar of the other Twake apps shows it too: it frames the same window. The message this frame posts to the page around it does not carry the group.
- The person who calls a group sees no change.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: people answer in the name of the group ("Accueil, bonjour"), so they need it before they pick up.
- Scope: `apps/web` (`callGroup.ts`, `softphone.tsx`, `components/CallPanel.tsx`, `pages/Recents.tsx`).

## 2026-12-25, [UI] Try again on the voicemail page, no deletion while erasing, a rate rounded down

- Decision: when the messages cannot be read, the voicemail page has a "Réessayer" button, as the administration pages do. The page still tries again by itself.
- A recording that is being erased has no "Supprimer".
- The share of reconciled calls is rounded down, with one decimal: it reads "100 %" only when every call was matched.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a rate of 100 % next to calls not matched reads as a mistake, and hides that some are to look at.
- Scope: `apps/web` (`pages/Voicemail.tsx`, `pages/Supervision.tsx`, `pages/admin/Trunks.tsx`).

## 2026-12-25, [UI] An administrator confirms the mailboxes held back from the alert

- Decision: the alert on mailboxes held back has a button. Its question gives the counts read at that moment, not those of the alert. For a removal it says that the messages left are lost for good. For a set-aside it says that they are kept.
- When both are held, the question names both: the Gateway takes one confirmation for all that is held back.
- The alert on transcriptions kept has no button. It says to contact the platform team, who must first check the voicemail server.
- The alerts name no API path, no variable and no component of the platform.
- The number of an alert is a line of its facts, with a name ("Boîtes vocales : 12 sur 40", "Minutes d'échec : 12"). The sentence says what happened and what to do.
- Red is for what is lost: the removal and its "Oui". A set-aside is not red, unless its confirmation also covers a removal: then its "Oui" is.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: an administrator of an organisation has the right to confirm, but has no way to call the API or to read the settings of the platform.
- Scope: `apps/web` (`pages/admin/Alerts.tsx`, `admin/heldBack.ts`), `packages/telephony-client`.

## 2026-12-25, [UX] A member who is no longer active gets one screen

- Decision: when the Gateway answers `MEMBER_INACTIVE`, to `/me`, to the event stream or to any other request, the whole app gives way to one screen: "Votre compte n'est plus actif" / "Your account is no longer active", "Contactez l'administrateur de votre organisation." / "Contact your organisation's administrator.", and a button to sign out. No error text, no code.
- The event stream stops and is not opened again, and the softphone stops for good. A reload asks again: a member enabled again gets the app back.
- A call under way goes on: the screen and the stop of the softphone wait for its end.
- The page of the call bar in the other Twake apps stops the same way and shows nothing. It says `off`, as for a person without an extension.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the Gateway refuses every request of such a member, so nothing in the app can work, and asking again changes nothing until the platform says otherwise.
- Scope: `packages/telephony-client` (`connect`, `onInactive`), `apps/web` (`gateway.tsx`, `softphone.tsx`, `components/Inactive.tsx`, `App.tsx`).

## 2026-12-25, [UI] The row of the mailboxes held back shows the numbers of its question

- Decision: while mailboxes are held back, the alert's row gives the numbers read from the Gateway now. The question takes them from the same reading. Once nothing is held, the row gives the numbers of the alert again.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: an alert keeps the numbers it was raised with. After a refusal because the number changed, the row said 9 and the question 10.
- Scope: `apps/web` (`pages/admin/Alerts.tsx`), `packages/telephony-client`.

## 2026-12-25, [UX] The filter of the alerts gives each cause a short name

- Decision: in the filter, each cause has a short name of its own, whole in the closed field at 360 px, in French and in English. The list keeps the full sentence.
- Every cause the page has a sentence for is in the filter, those of the webhooks, the transcriptions and the notices included.
- Two causes never have the same name: a threshold starts with "Seuil", a cap with "Plafond". A cause without a short name fails the types and a test.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the sentences were cut in the closed field, and two causes were both called "Appels simultanés".
- Scope: `apps/web` (`pages/admin/Alerts.tsx`).

## 2026-12-25, [UX] The row of the mailboxes held back says what came of the confirmation

- Decision: once confirmed, the row and the message at the top say the same text: "Confirmé, en attente de la prochaine synchronisation des boîtes vocales." / "Confirmed, waiting for the next synchronisation of the mailboxes.", or "en attente du serveur de messagerie vocale" / "waiting for the voicemail server" when the Gateway says so. Then the result, on its own: how many were set aside, how many removed, or that a part was not done because the number changed, or was refused.
- A part the Gateway says nothing about is "not known", never done.
- While a confirmation waits, the page reads its state again every 3 seconds, and stops once the result is there.
- The question of a removal says "Ces boîtes ne contiennent plus de message." / "These mailboxes contain no messages any more." when the Gateway knows it, else that the messages are lost for good. The removal stays red in both cases.
- With no time for a return (`VOICEMAIL_GRACE_DAYS=0`), the question of a set-aside promises no return, and announces a second confirmation if too many mailboxes are to be removed.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a confirmation is applied later, and in parts. The person who gave it needs to know which part was done, without reading the page again.
- Scope: `apps/web` (`pages/admin/Alerts.tsx`, `admin/heldBack.ts`, `admin/ui.tsx`), `packages/telephony-client`.

## 2026-12-25, [UX] A suspended organisation is said in one sentence

- Decision: while an organisation is suspended no call is possible, emergency numbers included, and the app says it is suspended.
- Decided by: Quentin Valmori (CTO), 2026-12-25, for the line above only. What follows is a default choice made while implementing, not yet confirmed by Quentin Valmori.
- The dialer says "Le téléphone de votre organisation est suspendu. Contactez votre administrateur." / "Your organisation's phone is suspended. Contact your administrator.", and its call button is off. The state in the top bar reads "Téléphone suspendu" / "Phone suspended", with no status to choose. An administrator reads the same sentence.
- An emergency number typed in the dialer says first to call it from another phone.
- It is a sentence, not a screen: the rest of the app stays. Recents and the settings kept in the browser stay readable. The voicemail page says the same sentence, because the Gateway does not read the mailbox of a suspended organisation.
- The page learns it from `/me`, read again at the event `phone.changed` and each time the event stream comes back. The softphone stops while it is suspended, once no call is under way, and starts again by itself. This replaces the endless retry of "A page follows its organisation losing the phone, and getting it back" (2026-12-24) whenever `/me` says suspended.
- A member who is no longer active still gets their own screen, whatever `/me` said before.
- Why: "not connected" reads as a breakdown that will pass. A suspension only ends when the organisation has seats again.
- Scope: `apps/web` (`gateway.tsx`, `softphone.tsx`, `pages/Dialer.tsx`, `pages/Voicemail.tsx`, `components/StatusMenu.tsx`, the texts).

## 2026-12-25, [UX] The names of the links stay whole on 320 px and with a large text

- Decision: under 360 px, the names of the bottom bar get a little smaller (10.9 px on 320 px), so that the six links of an administrator are whole. With a large text chosen in the browser, they grow up to 16 px and never wider than the screen.
- In the side menu of a large screen, a name too long for the menu goes on to a second line, cut between syllables where the browser knows the language.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the sixth link was cut on 320 px, and three links were out of the screen with a text at 200 %.
- Scope: `apps/web` (`ds/NavRouteLink`, `components/Layout.tsx`).

## 2026-12-25, [UX] Recents and voicemail keep their list through an outage

- Decision: when the calls or the messages cannot be read again because the service does not answer, the list already on screen stays, under a warning that it may be out of date. The warning goes at the next good read, which is automatic, so it has no button. A message being played goes on. A refusal, or an outage before the first list, still shows the error alone.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a list a few minutes old is more useful than an error, and hiding it cut the message being listened to.
- Scope: apps/web, Recents and Voicemail.

## 2026-12-25, [UI] A long name in a call wraps, it is not cut

- Decision: in the call window and on the call bar, a name or a group too long for the line goes on to the next one, even without a space in it. The button that completes a transfer grows with the two names.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: the end of a name can be what tells two people apart, and a touch screen has no tooltip to show it.
- Scope: `apps/web` (`components/CallPanel.tsx`).

## 2026-12-25, [UX] The settings and the dialer ask again until they have an answer

- Decision: the forward of calls, the emergency site, the notifications of this browser and what the platform can call are asked again, by themselves, while the service does not answer. The error stays on screen meanwhile and goes with the first answer. After that they are not read again while the page is open, so nothing being typed is replaced.
- "Not offered here" (a 404) is an answer: nothing is shown and nothing is asked again.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: an outage as the page opened left an error, or a missing section, until the page was loaded again.
- Scope: `apps/web` (`useUntilRead.ts`, `pages/CallRulesSettings.tsx`, `pages/NotificationSettings.tsx`, `pages/Dialer.tsx`).

## 2026-12-25, [UX] An app opened while the service is down completes itself

- Decision: when the service does not answer as the app opens, the app asks who the person is again, by itself, until it knows. The links, the settings and the calls that depend on it then appear without a reload.
- Meanwhile the settings say why, in the language of the person: "Votre compte n'a pas pu être chargé : le service de téléphonie ne répond pas" / "Your account could not be loaded: the phone service does not answer".
- The wait between two tries grows up to 30 seconds and is random, so that all the open pages do not ask at once when the service is back. A refusal is not asked again, and a member who is no longer active is told so for good.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: one failed request as the app opened hid half of it until a reload.
- Scope: `apps/web` (`gateway.tsx`, `pages/Settings.tsx`).

## 2026-12-25, [UX] Recents and voicemail say they are loading

- Decision: while the first list is on its way, the page says "Chargement…" / "Loading…" under its title. The text comes after half a second, so a fast answer does not flash it, and it is said once to assistive tech.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: with a slow service, a title alone reads as an empty list.
- Scope: `apps/web` (`components/Loading.tsx`, `pages/Recents.tsx`, `pages/Voicemail.tsx`).

## 2026-12-25, [UX] The end of a suspension brings the settings back

- Decision: when an organisation is no longer suspended, an open page asks again for the status of the person, the forward of calls and what the dialer can call. This is the one exception to "The settings and the dialer ask again until they have an answer" (2026-12-25), where an answer is final.
- The forward of calls already on screen stays through the suspension, with what is typed in it.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a suspended organisation is told it has none of these. A page opened then missed them until a reload.
- Scope: `apps/web` (`useUntilRead.ts`, `presence.tsx`).

## 2026-12-25, [UI] More room for the names on a small screen

- Decision: on a small screen the messages of the voicemail start under the page title, as the recent calls do, and the room beside the picture of a person is 16px in both lists.
- In the settings, the name and the address of the person wrap instead of being cut.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: at 320 px, the picture, the play button and the empty room around them took half of the line.
- Scope: `apps/web` (`RowAvatar.tsx`, `Voicemail.tsx`, `Settings.tsx`).

## 2026-12-25, [UI] A list of people fades while there is more below

- Decision: the last lines of the list of people found (dialer, transfer) fade while the list can still scroll. At its end, and when everyone fits, nothing fades.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a touch screen shows no scrollbar, and in the call window of a small screen the second person looked hidden under the buttons.
- Limit: a browser without scroll-driven animations shows the list as before.
- Scope: `apps/web` (`ResultList.tsx`).

## 2026-12-25, [UX] The calls in the bar of another app move to a new version by themselves

- Decision: the page of the calls in the bar of another app reloads by itself once a newer build is served, between two calls. It looks when the page is shown or hidden and when the event stream opens, then waits one to ten minutes, drawn by each page. Just before, it checks the build again and renews the sign-in without a word: if the person would have to sign in, the page stays as it is until the next look. Once per build.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: this page shows nothing between two calls, so nobody can be told to reload it, and nothing is lost when it does. The wait spreads the registrations of everyone who has the page open when a version is deployed. The frame keeps the right to ring that a click in the app around it gave.
- Scope: `apps/web/src/quietReload.ts`, `apps/web/src/components/NewVersion.tsx`.
- Limit: not in Safari, where the sound after such a reload was not measured. This window does not ring while it reloads.

## 2026-12-25, [UX] A hidden page moves to a new version by itself

- Decision: a page of the app hidden for at least a minute reloads by itself once a newer build is served, under the rules of the calls in the bar (its own wait, the build checked again, the sign-in renewed without a word, once per build). The dialog that offers the reload stays for a page on screen. "Not now" closes the dialog only.
- It waits while something would be lost: a call, going on or being placed, a field filled, a dialog or a menu open, a message playing, or the person last in the contacts or in the feedback form.
- Decided by: default choice made while implementing, not yet confirmed by Quentin Valmori.
- Why: a page left open for days kept the version it was loaded with, and what it does not know yet it cannot say.
- Scope: `apps/web/src/quietReload.ts`, `apps/web/src/components/NewVersion.tsx`.
- Limit: never in the settings and the administration, where a choice not saved yet does not show. Only in Chromium: after such a reload Firefox does not ring until the next click, and Safari was not measured. These pages keep the dialog.
