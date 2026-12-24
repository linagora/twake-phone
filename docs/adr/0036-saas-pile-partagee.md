# ADR 0036 : SaaS multi-tenant sur une pile partagée, un domaine SIP par client

Date : 2026-11-15. Révisé : 2026-12-22. État : acceptée, code aligné en partie. Remplacé par : aucun. Précise : ADR 0004, 0005, 0016. Décidée dans le fil de discussion du projet le 2026-11-15, après une consultation par messages directs le 2026-11-14 : trois personnes consultées, une réponse (contre une pile par client, sans avis sur Wazo).

## Contexte

TwakePhone sera vendu en SaaS dans Twake Workplace, à plusieurs organisations. La passerelle sépare déjà les organisations (`tenant_id` en base). Le chemin des appels n'en sert qu'une : OpenSIPS indexe les postes par leur seul numéro (`use_domain 0`), et Wazo n'a qu'un tenant (`twakephone`). Deux options ont été pesées : une pile par client, ou une pile partagée.

## Décision

- Une seule pile (OpenSIPS, rtpengine, PostgreSQL, Wazo, passerelle) sert toutes les organisations. Pas de pile par client.
- Chaque organisation a son domaine SIP. OpenSIPS passe en multi-domaine (`use_domain 1`).
- Les postes, les contacts, les règles d'appel, les groupes et les numéros directs sont indexés par `(tenant, poste)`. Le poste 101 de deux clients désigne deux postes distincts.
- Chaque organisation a son tenant Wazo, au lieu du seul tenant `WAZO_TWAKEPHONE_TENANT`.

## À préciser

Réglé le 2026-12-16 (journal `packages/provider-opensips/docs/decisions.md`) :

- OpenSIPS : `use_domain 1` sur `auth_db` et `usrloc`. Pas de module `domain` : la table `sip_domains (domain, tenant_id)`, tenue par la passerelle, donne le tenant d'une requête (`route[tenant]`) ; un domaine inconnu est refusé.
- Le tenant d'une requête est `$avp(tenant)` (lié à la transaction), gardé avec le dialogue ; un appel de l'opérateur prend celui qui a le numéro appelé, si l'un de ses trunks déclare l'adresse d'où vient l'appel.
- Chaque requête SQL du script nomme le tenant (`subscriber` : le domaine) ; `tenant-isolation.spec.ts` échoue sur celle qui l'oublie.
- Plusieurs tenants partagent une base OpenSIPS ; les CDR (`acc`, `missed_calls`) et les événements portent `tenant_id`.
- Chaque organisation a ses trunks et ses numéros directs dans cette base (2026-12-23) ; un numéro ou un enregistrement chez l'opérateur n'est qu'à une seule.
- L'appel d'une salle et le clic pour appeler sont ceux de l'organisation pour laquelle la passerelle a donné l'autorisation (`dial_out_grants`, 2026-12-24).

Propositions, pas encore décidées :

- Source du tenant d'une session : le jeton OIDC de LemonLDAP (attend les faits sur LemonLDAP). `DEFAULT_TENANT` resterait pour le mode dev et une installation à un seul client.
- Wazo par organisation : un seul tenant Wazo sert encore toutes les organisations.
- Partage de la capacité : les plafonds par organisation ne bornent que les appels sortants (`route[outbound_limit]`, `opensips.cfg.tpl:1883`). Rien n'empêche encore une organisation de prendre toute la capacité de la pile en appels internes.

## Séquence

```mermaid
sequenceDiagram
  participant N as Navigateur (acme)
  participant O as OpenSIPS
  participant P as PostgreSQL
  participant W as Wazo (tenant acme)
  N->>O: REGISTER sip:101@acme.phone…
  O->>P: subscriber (101, acme)
  O->>O: save location (101, acme)
  N->>O: INVITE sip:102@acme.phone…
  O->>P: call_rules, droits de (102, acme)
  O->>O: lookup location (102, acme)
  O->>N: INVITE vers le poste 102 d'acme, jamais celui de beta
  N->>O: INVITE vers la messagerie
  O->>W: INVITE vers le tenant acme
```

`save` et `lookup` utilisent le poste et son domaine (`use_domain 1`).

## Code actuel, à aligner

- OpenSIPS : aligné (voir « À préciser ») ; `usrloc` reste en `single-instance-no-db`.
- Wazo : la configuration de la messagerie est par tenant (`tenant_integrations`, en-tête `Wazo-Tenant`), mais le script d'installation ne crée qu'un tenant, `TWAKE_TENANT = os.environ.get('WAZO_TWAKEPHONE_TENANT','twakephone')` (`docker/wazo/bootstrap.py:25`).
- Passerelle : alignée pour l'authentification (`MULTI_TENANT=1` refuse une identité sans organisation, `auth.ts:219`), OVHcloud et les boîtes vocales (configurés par tenant ; l'environnement n'amorce que `DEFAULT_TENANT`, `main.ts:195`). Les postes viennent des événements de la plateforme, qui nomment l'organisation (`member-events.ts`).

## Compromis

- Gagné : une seule pile à exploiter, à surveiller et à faire monter en charge ; un nouveau client se crée par des lignes en base, sans déploiement.
- Perdu / coût : gros chantier sur le script OpenSIPS (4 662 lignes) et sur la passerelle ; une panne de la pile touche tous les clients.
- Limite connue : une erreur de filtre (une requête sans tenant) mélange deux clients ; chaque requête du script devra être testée avec deux tenants. Capacité de la pile commune non mesurée (banc de charge à venir). Découper Wazo autrement (une instance par client, par exemple) n'a pas été étudié.

## Alternatives écartées

- Une pile par client, créée par le chart : isolation forte et peu de code à changer, mais le coût et l'exploitation montent avec chaque client .

## Code

`docker/opensips/opensips.cfg.tpl`, `docker/wazo/bootstrap.py`, `apps/gateway/src/auth.ts`, `apps/gateway/src/main.ts`, `apps/gateway/src/member-events.ts`.
