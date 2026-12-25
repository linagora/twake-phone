# ADR 0011 : OpenSIPS pousse ses événements à la passerelle, qui l'interroge par MI ; le CDR fait foi

Date : 2026-10-14. Révisé : 2026-11-14. État : acceptée. Remplacé par : aucun. Décidée à la PR 4a (étape 4), dans le fil de discussion du projet, après une sonde sur la stack locale.

## Contexte

Le softphone appelle sans la passerelle (ADR 0002, 0010). Or la présence des collègues, l'historique, le click-to-call et les renvois exigent qu'elle sache ce qui se passe sur le serveur SIP. OpenSIPS offre des événements poussés, des requêtes depuis le script, ou le sondage de son interface de gestion (MI).

## Décision

- Événements (`event_datagram`, JSON-RPC sur UDP) : la passerelle s'abonne par MI (`event_subscribe`), renouvelle à mi-vie. Écoutés : `usrloc` (`E_UL_CONTACT_INSERT`, `_UPDATE`, `_DELETE`, `E_UL_AOR_DELETE`), les nôtres levés par la configuration (`E_TWAKEPHONE_CALLING` avant le relais, `_RINGING` au premier 180/183, `_ANSWERED` au 200) et ceux de `acc` (`E_ACC_CDR`, `E_ACC_MISSED_EVENT`). Chacun porte appelant et appelé tels que composés.
- MI (`mi_datagram`, sans authentification) : l'abonnement, puis la relecture de l'état (`ul_show_contact` pour chaque poste de l'organisation, `dlg_list_ctx` un appel à la fois) à chaque (ré)abonnement ou quand `uptime` montre un redémarrage. Il écoute sur `MI_LISTEN_IP` (boucle locale), jamais sur `LISTEN_IP` ; `entrypoint.sh` refuse une adresse publique sauf `MI_ALLOW_PUBLIC=1`.
- CDR en base : tables `acc` et `missed_calls` (`SUBSCRIBER_SCHEMA`), écrites par OpenSIPS seul, référence des appels passés.
- `provider-opensips` : `CallTracker` (sans entrée-sortie) traduit en `call.created`, `.ringing`, `.connected`, `.ended`/`.failed` pour chaque partie, et `presence.changed` par poste. Un appel naît du CALLING, de la relecture, ou du premier événement qui nomme les deux parties.
- Présence d'un poste : en communication, sinon hors ligne (sans enregistrement), sinon le choix de la personne, sinon disponible. Elle vaut pour tout le tenant (`GET /presence`, diffusion WebSocket).
- Fin d'appel : 487 ou non répondu = manqué pour l'appelé ; 603 ou 600 = refusé pour les deux ; 486 = manqué pour l'appelé, occupé pour l'appelant ; 404 ou 477 : seul l'appelant lit l'échec.
- Côté passerelle : `call_history` est écrit avant `call.ended` ; si elle ne suit plus, les présences sont jetées avant les fins d'appel (`queue.ts`).
- La passerelle n'accepte que les datagrammes de l'adresse du MI et d'`OPENSIPS_EVENTS_FROM` ; une adresse seule vue rend le fournisseur `DEGRADED`.

## Séquence

```mermaid
sequenceDiagram
  participant G as Passerelle
  participant O as OpenSIPS
  participant N as Navigateur
  G->>O: MI event_subscribe (UDP, vie 120 s)
  G->>O: MI ul_show_contact (par poste), dlg_list_ctx (par appel)
  N->>O: INVITE
  O-->>G: E_TWAKEPHONE_CALLING
  O->>N: INVITE (relayé)
  N-->>O: 180
  O-->>G: E_TWAKEPHONE_RINGING
  N-->>O: 200
  O-->>G: E_TWAKEPHONE_ANSWERED
  N->>O: BYE
  O-->>G: E_ACC_CDR (+ ligne dans acc)
  G->>O: MI uptime, event_subscribe (toutes les 60 s)
```

Tracé depuis `opensips.cfg.tpl:3319` (`route[calling]`), `:4457`, `:4482` et `packages/provider-opensips/src/events.ts:235,350,386`.

## Compromis

- Gagné : rien ne bloque la signalisation (le datagramme part sans attendre) ; le CDR reste exact quoi qu'il arrive aux événements.
- Perdu / coût : UDP perd des datagrammes ; un appel décroché dont la fin manque reste « en communication » jusqu'à ce que deux renouvellements de suite (toutes les 60 s) ne le trouvent plus (`dlg_list_ctx`, appel par appel) ; son heure de fin est alors celle du premier. OpenSIPS et la passerelle doivent être sur un réseau de confiance, sans chiffrement ni authentification, et synchronisés (NTP) : l'échéance d'un enregistrement est une heure d'OpenSIPS.
- Limite connue : une réponse du MI tient dans un datagramme UDP (65 457 octets). La relecture demande donc un poste ou un appel à la fois ; les limites qui restent sont dans [CONFIGURATION.md](../CONFIGURATION.md#téléphonie). Avec plusieurs réplicas, chacun s'abonne aux événements (OpenSIPS les envoie à chaque adresse abonnée), garde son propre état (appels, présences, navigateurs réveillés) et prévient ses seuls écrans ; ce qui doit se faire une fois (Web Push, historique, webhooks d'appel, alertes) est fait par le seul détenteur du bail `provider:<tenant>` (2026-12-16, `apps/gateway/docs/decisions.md`). Les fenêtres d'une même personne ne sont pas distinguées. L'historique `call_history` est alimenté par ces événements ; `acc` n'est pas rejoué.
- Écart : l'ADR listait trois événements maison ; le code en abonne d'autres (`E_TWAKEPHONE_FORWARDED`, `_DND`, `_WAKE`, `_VOICEMAIL`, `_LIMIT`…, `provider-opensips/src/index.ts:44-64`).
- Écart : l'ADR disait que `/ready` répond toujours 200 ; le code répond 503 si un fournisseur n'est ni `CONNECTED` ni `DEGRADED` (`apps/gateway/src/app.ts:1706-1716`).

## Alternatives écartées

- `event_route` ou `rest_client` vers l'API : une requête HTTP par événement dans le chemin de signalisation, et une authentification côté OpenSIPS.
- `event_rabbitmq` ou `event_jsonrpc` : un broker de plus, ou une connexion TCP à exposer ; à revoir avec les réplicas.
- Lire `acc` seul : l'historique, pas la présence ni le temps réel.
- Module `presence` (SUBSCRIBE/NOTIFY) : la présence serait dans le navigateur, or la passerelle en a besoin.

## Code

`docker/opensips/opensips.cfg.tpl`, `docker/opensips/entrypoint.sh`, `packages/provider-opensips/src/events.ts`, `tracker.ts`, `subscriber.ts`, `apps/gateway/src/main.ts` (`OPENSIPS_EVENTS_*`).
