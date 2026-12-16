# ADR 0037 : OpenSIPS en actif/secours

Date : 2026-12-16. État : acceptée. Remplacé par : aucun. Précise : ADR 0004, 0011, 0036. Décidée par Clément le 2026-12-16, à la lecture du brief d'infra §B6 (haute disponibilité).

## Contexte

Le brief d'infra (§B6) demande qu'une panne d'OpenSIPS ne coupe pas le service longtemps. Les clients sont des navigateurs en WebSocket : chacun tient sa connexion avec une seule instance. JsSIP se reconnecte seul (2 à 30 s, `Transport.js:146-160`) et s'enregistre de nouveau (`UA.js:815-823` ; `softphone/src/index.ts:820-821, 1002-1005, 1021-1029`). Un actif/actif aurait demandé des enregistrements partagés et un seul enregistreur par trunk.

## Décision

- Un seul OpenSIPS actif à la fois, plus un secours. Pas de répartition de charge SIP.
- `usrloc` reste en mémoire (`single-instance-no-db`) : les navigateurs s'enregistrent de nouveau sur l'instance qui reprend.
- Les appels en cours sont relus en base au démarrage (`dialog` `db_mode 2`, écrit toutes les 5 s).
- `REGISTRANT_ENABLED` (1 par défaut) : à 0, `uac_registrant` n'est pas chargé ; `dispatcher`, `dialplan` et `uac_auth` restent. Une autre valeur que 0 ou 1 est refusée.
- `RTPENGINE_SOCK` accepte une liste : un seul ensemble, les appels sont répartis et un nouvel appel passe à un autre rtpengine quand l'un est perdu.
- `OPENSIPS_METRICS_PORT` (absent par défaut) charge `httpd` et `prometheus`, sur `OPENSIPS_METRICS_IP` (boucle locale par défaut, adresse privée seulement).
- La passerelle tolère une instance sans enregistreur : un `reg_reload` ou un `reg_list` refusé par l'MI (« Method not found ») est traité comme sans objet.

## Ce que l'infra doit garantir

- Jamais deux actifs en même temps : deux instances qui enregistrent le même trunk chez l'opérateur, ou qui répondent aux mêmes navigateurs, se disputent les appels.
- Un secours à chaud démarre avec `REGISTRANT_ENABLED=0` ; sinon une seule réplique, replanifiée par l'orchestrateur quand elle tombe.
- L'adresse WebSocket (et celle du trunk) passe à l'instance qui reprend : même nom, ou service qui désigne l'actif.
- Au basculement du secours à chaud : l'enregistrement du trunk doit passer à lui (redémarrage avec `REGISTRANT_ENABLED=1`), sinon l'opérateur n'envoie plus d'appel entrant.

## Durée d'un basculement

Reconnexion des navigateurs : 2 à 30 s, puis le temps que l'infra désigne la nouvelle instance, le démarrage (tables du trunk, relecture des dialogues) et l'enregistrement du trunk. Pendant ce temps, aucun appel entrant n'arrive aux navigateurs.

## Compromis

- Gagné : peu de code, pas d'état partagé entre instances.
- Perdu / coût : un instant sans appels entrants ; un secours inutilisé.
- Limites connues :
  - Un appel en cours au basculement : la jambe du navigateur pointe vers le WebSocket de l'ancienne instance. Il n'y a pas de reprise du média ni de la signalisation de cette jambe. Lu dans le script (`opensips.cfg.tpl`, `create_dialog("BP")` ligne 1723 et `"Bp"` ligne 2354, `options_ping_interval` ligne 194, `local_route` ligne 4478) : les dialogues avec l'opérateur sont créés avec le ping (P ou p), ils sont relus avec leurs drapeaux ; l'instance qui reprend envoie donc un OPTIONS au navigateur dans les `CALL_PING_SEC` (30 s), qu'elle ne peut pas lui remettre (le navigateur est connecté ailleurs ou pas encore revenu), et sans réponse en `CALL_PING_TIMEOUT_SEC` (15 s) elle termine l'appel par un BYE aux deux côtés : un appel avec l'opérateur est coupé au plus tard environ 45 s après la reprise, et la CDR est écrite. Un appel d'urgence n'est jamais pingué : il dure jusqu'à `EMERGENCY_RESTORED_SEC`. Lecture du script seulement, pas vérifiée sur un basculement réel.
  - Les appels en train de sonner, et ceux répondus depuis moins de 5 s, sont perdus (pas écrits en base).
  - Les compteurs de `fraud_detection` repartent de zéro.
  - Pas de répartition de charge SIP : un seul OpenSIPS porte tous les appels.

## Alternatives écartées

- Actif/actif avec `usrloc` partagé en base ou en cluster : plus de pièces, un enregistreur de trunk à désigner, et les navigateurs se réenregistrent de toute façon.

## Code

`docker/opensips/entrypoint.sh`, `docker/opensips/opensips.cfg.tpl`, `docker/opensips/Dockerfile`, `packages/provider-opensips/src/index.ts`, `packages/provider-opensips/src/opensips-ha.spec.ts`, `docs/CONFIGURATION.md`.
