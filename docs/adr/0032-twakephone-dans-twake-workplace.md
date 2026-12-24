# ADR 0032 : TwakePhone dans Twake Workplace, par une coquille Cozy qui l'encadre

Date : 2026-10-30. Révisé : 2026-12-24. État : remplacée. Remplacé par : les décisions du 2026-12-24 de [l'app web](../../apps/web/docs/decisions.md) (la coquille est retirée, Twake Workplace ouvre TwakePhone à son adresse). Précise 0006 ; s'appuie sur 0031. Décidée à l'étape 9 du plan, dans le fil de discussion du projet (« faire ce qu'il manque pour arriver au niveau du POC »).

## Contexte

Le POC était une app Cozy ; 0006 l'a remplacée par une app web autonome (OIDC), donc TwakePhone n'est plus dans Workplace et `phone-link` ouvre une app absente. La fiche TWP-633 et le CCTP CANUT §7.4.6.2 demandent un écran « Softphonie » et le click-to-call sur tout numéro. Workplace a une forme pour cela : la coquille (`cozy-twakechat`, `cozy-twakemail`).

## Décision

- `apps/workplace` : une app Cozy (slug `phone`, drapeau `phone.embedded-app-url`), barre Twake, `apps/web` dans une iframe `allow="microphone; autoplay; clipboard-write"`. Aucune dépendance Cozy dans `apps/web`. `FRAME_ANCESTORS` nomme les instances.
- Encadrée, l'app reprend sans clic la session que la personne a chez le fournisseur d'identité (`@linagora/twake-oidc`). Sans session, le cadre le dit à la coquille (`twake-embed:login-required`) et toute la page passe par TwakePhone pour se connecter, puis revient à l'adresse donnée dans `?workplace=`, si `PLATFORM_ORIGINS` la liste. Une fois par cinq minutes et par onglet ; sinon la connexion s'ouvre dans une fenêtre, au clic : le fournisseur d'identité refuse de montrer sa page dans un cadre. Le jeton se renouvelle de la même façon, sans `offline_access`.
- L'intent `CALL` (`io.twake.phone.number`) : le service `/intents` valide (`toDialTarget`) et confie le numéro par `BroadcastChannel` à une fenêtre visible qui prend un Web Lock (`dial-claim`, `twakephone.dial`, accusé `twakephone.dial-ack` 1 s). Sans fenêtre en 400 ms : `phone-link` ouvre `#/bridge/?dial=<numéro>`. Rien n'est composé.
- La coquille n'a aucun droit sur les contacts de la personne (`io.cozy.contacts`). Le serveur SIP et l'annuaire nomment les numéros ; un numéro qu'ils ne connaissent pas s'affiche tel quel.

## Séquence

```mermaid
sequenceDiagram
  participant D as Drive (phone-link)
  participant C as Coquille (/intents)
  participant F as Fenêtre Twake Phone
  participant T as TwakePhone (cadre)
  D->>C: intent CALL (numéro)
  C->>F: BroadcastChannel, dial-claim (Web Lock)
  F->>T: postMessage twakephone.dial
  T-->>F: twakephone.dial-ack (/?dial=, rempli)
  Note over C: sans fenêtre : onglet #/bridge/?dial=
```

Source : `apps/workplace/src/dialRelay.js`, `apps/web/src/embedded.ts:27`.

## Compromis

- Gagné : TwakePhone dans la grille d'apps sans seconde application ; un lien ne compose jamais (0031).
- Coût : un cadre tiers, une connexion par fenêtre. Un numéro absent de l'annuaire s'affiche tel quel dans les Récents, la messagerie et le panneau d'appel, jusqu'à la recherche par numéro dans Common Contacts.
- Limite connue : `BroadcastChannel` et Web Lock sont cloisonnés par site (un domaine de la liste des suffixes publics sépare Drive de Twake Phone : l'app s'ouvre dans un onglet). La première fenêtre visible prend le numéro même si son cadre est déconnecté. Le `frame-src` de cozy-stack doit admettre l'origine de TwakePhone. Non fait : le widget (0034), l'essai sur LemonLDAP::NG, la publication au registre Cozy, l'usage de `phone-link` par Drive, Contacts et Mail. L'e2e joue un faux cozy-stack, un seul site, Chromium.

## Alternatives écartées

- Remettre l'app Cozy du POC : deux applications (0006).
- Un intent qui compose : un lien ne compose jamais.
- Lire tout le carnet d'adresses dans le navigateur pour nommer les numéros (fait jusqu'au 2026-12-24) : un droit sur tous les contacts pour en afficher quelques-uns.
- Relayer à une fenêtre en arrière-plan : un clavier que personne ne voit.
- Connexion dans le cadre par redirection : refusée par le fournisseur d'identité.

## Code

`apps/workplace/` (`manifest.webapp`, `src/dialRelay.js`, `src/frameSignIn.js`, `test/workplace.e2e.mjs`), `apps/web/src/embedded.ts`, `apps/web/src/auth/AuthProvider.tsx`, `apps/web/src/auth/workplace.ts`, `packages/phone-link/src/index.tsx`.
