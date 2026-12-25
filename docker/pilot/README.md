# Kit pilote : TwakePhone sur une machine, pour un test réel

Tout le MVP web sur une seule machine Linux joignable depuis Internet, pour que quelques personnes s'appellent depuis leur navigateur : l'app, la passerelle, OpenSIPS et rtpengine, PostgreSQL, derrière Caddy qui sert le tout en HTTPS sur un seul nom de domaine. Le profil `demo` ajoute un fournisseur d'identité (Keycloak) et un RabbitMQ où trois personnes de test reçoivent leur poste, pour essayer sans rien brancher. Sans ce profil, le kit se raccorde au SSO et aux événements de votre plateforme Twake.

Ce que le pilote permet : se connecter, appeler un collègue de navigateur à navigateur, le mettre en attente, le transférer, retrouver ses appels dans les Récents, être prévenu d'un appel quand aucune fenêtre de l'app n'est ouverte (notifications d'appel à activer dans Réglages, navigateur lancé ; la machine doit joindre en HTTPS les services de push des navigateurs, `PUSH_PROXY` pour passer par un proxy). Avec un trunk SIP, appeler et recevoir des numéros extérieurs (section « Relier un opérateur », pour un pilote averti). Les appels vers l'extérieur sont bornés dès l'installation (plafonds par défaut, étape 6b : « Droits, plafonds et repli »). Ce qu'il ne permet pas encore : le mobile.

## Ce qu'il faut

- Une machine Linux **x86_64 (amd64)** : les images ne sont pas construites pour ARM. 2 vCPU et 4 Go de RAM suffisent pour un pilote.
- Docker Engine 25 ou plus avec le plugin Compose (`curl -fsSL https://get.docker.com | sh` l'installe ; le paquet `docker.io` de certaines distributions est trop ancien).
- Une adresse IPv4 publique, directe ou en NAT 1:1 (le cas de la plupart des clouds).
- Un nom de domaine qui pointe sur cette adresse (enregistrement A), avant le premier démarrage : Let's Encrypt le vérifie, et OpenSIPS le résout à son démarrage. Un enregistrement **DNS seul** : un proxy (le nuage orange de Cloudflare) cache l'adresse de la machine et le son ne passe pas.
- Ouverts depuis Internet : `80/tcp` et `443/tcp` (Caddy), `30000-30999/udp` (le son, rtpengine ; `init.sh` le rappelle). Un kit installé avant l'étape 6b ouvrait `30000-30100/udp` : élargir la règle du pare-feu (de la machine et du cloud) à `30000-30999/udp` avant de mettre à jour. Rien d'autre : tout le reste écoute sur la boucle locale, sauf les sockets d'où OpenSIPS envoie ses événements, sur un port éphémère de toutes les adresses, où il ne lit rien (« Ce qui tourne ») ; un pare-feu qui n'ouvre que ces ports les ferme aussi.
- Pour les testeurs : Chrome, Edge ou Firefox récent, un casque, un réseau qui laisse passer l'UDP sortant (pas de serveur TURN dans le pilote, voir « Limites »).

## Démarrer

```bash
git clone https://github.com/linagora/twake-phone.git && cd twake-phone/docker/pilot
./init.sh phone.example.org vous@example.org --demo          # écrit .env : domaine, TLS, adresse du son, secrets
docker compose up -d --build --wait --wait-timeout 600        # premier démarrage : construction des images, quelques minutes
```

Puis ouvrir `https://phone.example.org`, « Se connecter », et entrer avec `alice`, `bob` ou `carole` : leurs mots de passe sont `ALICE_PASSWORD`, `BOB_PASSWORD` et `CAROLE_PASSWORD` dans `.env`. Alice (101) administre la plateforme, Bob (102) et Carole (103) non. Deux personnes, deux navigateurs (ou une fenêtre privée), et Alice compose 102.

`init.sh` déduit l'adresse du son (`RTPENGINE_INTERFACE`) : l'adresse de la machine, et l'adresse publique que le domaine résout, sous la forme `privée!publique` quand elles diffèrent. Il s'arrête plutôt que de deviner : un domaine qui ne résout pas encore, une adresse privée ou de boucle, ou une adresse qui n'est pas celle par laquelle la machine sort sur Internet (demandée à `api.ipify.org` quand `curl` est installé). `--public-ip` donne l'adresse publique quand le DNS n'est pas encore à jour. Il ne réécrit jamais un `.env` existant, et refuse tant que les volumes du kit existent (« Repartir de zéro »).

**Navigateurs sur le réseau local de la machine, derrière un NAT** (poste de test dans les mêmes murs que le serveur, même hôte) : avec une seule interface (`privée!publique`), rtpengine donne l'adresse publique à tout le monde, et le navigateur ne la joint pas depuis l'intérieur du NAT (l'ICE n'aboutit jamais, alors que le son de l'opérateur passe). Ajouter au `.env` `RTPENGINE_INTERFACE_INTERNAL=<adresse privée>` (celle que les navigateurs joignent) et `RTPENGINE_INTERFACE_EXTERNAL=<privée>!<publique>` : les navigateurs, LiveKit SIP et Wazo reçoivent la première, l'opérateur la seconde (ADR 0030). Les deux ou aucune ; `RTPENGINE_INTERFACE` reste exigée et est alors ignorée. Des navigateurs des deux côtés du NAT ne sont pas couverts. Pour des navigateurs sur Internet, ne rien ajouter.

Vérifier l'installation, avec le profil `demo` : deux personnes se connectent, s'appellent, s'entendent, retrouvent l'appel dans leurs Récents, et la console d'administration de Keycloak ne répond pas depuis Internet. Depuis un autre poste que la machine (depuis elle-même, le son vers sa propre adresse publique dépend de l'hébergeur), avec Node 22.13 et plus ou 24 et plus, Yarn 1 et Chromium (`npx playwright-core install --with-deps chromium`) :

```bash
yarn install --frozen-lockfile
PILOT_URL=https://phone.example.org ALICE_PASSWORD=... BOB_PASSWORD=... yarn e2e:pilot
```

## Votre plateforme Twake (sans le profil `demo`)

`./init.sh phone.example.org vous@example.org` (sans `--demo`) laisse à remplir dans `.env` :

- **Identité.** Un client OIDC public `twakephone-web` (code + PKCE S256, sans secret), URL de retour `https://<domaine>/callback`, URL après déconnexion `https://<domaine>/`, origine web `https://<domaine>`. Son jeton d'accès doit être un JWT dont l'audience est la passerelle (`twakephone-gateway` : un « audience mapper » sur Keycloak, une audience additionnelle sur LemonLDAP::NG), et pas l'identifiant du client `twakephone-web` ([pourquoi](../../docs/CONFIGURATION.md#jeton-daccès-de-lapp-web)). Dans `.env` : `OIDC_AUTHORITY` (l'émetteur), `JWT_ISSUER` (le même), `JWT_JWKS_URL` (ses clés), `JWT_AUDIENCE`. `JWT_USER_CLAIM` est la revendication qui porte l'`uuid` du membre, celui des événements (`preferred_username` par défaut). Administrateurs : `ADMIN_USERS`, une liste de ces identifiants, ou un rôle du jeton (`JWT_ROLES_CLAIM`, `ADMIN_ROLE`, `twakephone-admin` par défaut). Pour plusieurs organisations : `MULTI_TENANT=1` et `JWT_TENANT_CLAIM`, la revendication qui porte l'organisation de la personne ; sans elle, la passerelle ne démarre pas.
- **Postes.** `RABBITMQ_URL`, le RabbitMQ de la plateforme (`amqps://` pour un serveur distant), et `DEFAULT_TENANT`, l'identifiant de votre organisation (l'`organizationId` des événements). La passerelle fait les comptes SIP à partir des événements `b2b.member.*`. Un poste (comme un numéro de groupe) a 2 à 6 chiffres, le premier n'étant pas 0 : composé, tout autre numéro serait pris pour un numéro public ; un poste qui n'en est pas un est refusé, avec un avertissement au journal.

## Sans nom public (`TLS=internal`)

Pour un essai sur un réseau interne, sans Let's Encrypt : `./init.sh phone.test internal --demo --public-ip <adresse de la machine>`. Caddy signe alors avec sa propre autorité, que chaque navigateur doit accepter :

1. Le nom doit résoudre partout : sur la machine (OpenSIPS le résout au démarrage) et sur chaque poste de test, par le DNS interne ou une ligne `<adresse> phone.test` dans `/etc/hosts`.
2. Récupérer l'autorité après le premier démarrage : `docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt ./twakephone-ca.crt`.
3. L'importer sur chaque poste comme autorité de confiance (Chrome et Edge : magasin du système ; Firefox : Paramètres, Certificats, Autorités).

## Relier un opérateur (trunk SIP, étape 6a)

> **Pour un pilote averti seulement, tant que l'opérateur réel n'a pas été essayé.** Les numéros d'urgence partent vers l'opérateur, mais la localisation qu'il transmet est celle de l'adresse déclarée chez lui pour le numéro présenté, que l'administrateur choisit par site (ADR 0024 : un site a une adresse, un numéro de son trunk et des personnes ; sans site, le numéro direct de la personne, puis celui du trunk), pas celle de la personne elle-même (télétravail : un site de plus), et rien ne la précise (aucun `Geolocation`). Avant de brancher un vrai trunk : déclarer chez l'opérateur l'adresse de chaque numéro direct, de chaque numéro de site et du numéro par défaut, vérifier avec lui que les numéros courts d'urgence (15, 17, 18, 112, 114, 115, 119, 191, 196, 197, 116000) sont acceptés tels quels sur ce trunk, et dire aux personnes du pilote que leur téléphone habituel reste celui des urgences. Un appel d'urgence qui échoue (pas de trunk, aucun serveur joignable, refus de l'opérateur) dit dans l'app d'appeler depuis un autre téléphone ; il ne dépend pas de la base (OpenSIPS garde en mémoire le trunk par défaut, relu toutes les 15 s) et n'est jamais coupé par `TRUNK_MAX_CALL_SEC`. Les numéros courts du plan français que la plateforme achemine ou refuse (urgences, 116xxx, 118xxx) ne peuvent être le poste de personne, ni le numéro d'un groupe, ni la cible d'un numéro direct : la passerelle refuse un tel poste, avec un avertissement au journal, et nomme au démarrage ceux qu'une version précédente aurait gardés. Les obligations d'acheminement et de localisation des appels d'urgence (code des postes et des communications électroniques) ne sont pas validées pour un usage au-delà d'un pilote.

Sans trunk, on s'appelle entre postes. Avec un trunk SIP (OVHcloud ou tout trunk standard, ADR 0016), chacun compose un numéro public depuis le clavier et présente son numéro direct (SDA), et les numéros directs font sonner un poste ou un groupe. Ce qui sort : les urgences toujours, puis ce que le trunk permet (`TRUNK_ALLOWED` : fixe, mobile, gratuit et 0806 à 0809 par défaut ; l'outre-mer, même composé comme un numéro national en 0262, 0590, 0639, 0690, 0976…, seulement si on l'ajoute ; l'étranger seulement vers les pays listés dans `TRUNK_COUNTRIES`). Les numéros surtaxés ne sortent jamais, ni les satellites et autres indicatifs d'aucun pays, ni les tranches surtaxées connues des pays listés, ni les renseignements (118xxx) ; les numéros européens 116xxx (116006, 116111…) sortent comme des numéros gratuits. Un refus se voit dans l'app, avec la raison (403). Composer un numéro direct de la plateforme sonne le poste ou le groupe sans passer par l'opérateur. Un appel avec un correspondant extérieur ne se transfère pas encore (ni directement ni après consultation) : l'app le dit, et l'opérateur ne reçoit jamais de REFER.

1. **Le socket du trunk.** OpenSIPS parle à l'opérateur par un socket UDP IPv4 à lui (jamais celui des téléphones) : `TRUNK_LISTEN_IP`, une adresse de la machine (l'adresse privée derrière un NAT 1:1 ; `127.0.0.1` par défaut, donc fermé), et `TRUNK_PORT` (`5070` par défaut). Par défaut, aucune adresse externe n'est annoncée : l'opérateur répond là d'où viennent les paquets. `TRUNK_ADVERTISE` (`hôte[:port]`, l'adresse publique) est annoncé à sa place dans l'enregistrement, le `Via` et le `Record-Route`. Derrière un NAT 1:1, vérifier au premier appel entrant que le BYE de l'opérateur arrive (`docker compose logs opensips`) : OpenSIPS fait du Record-Route, et un opérateur qui suit la Route sans corriger le NAT l'enverrait à l'adresse privée ; dans ce cas, donner `TRUNK_ADVERTISE`. Derrière un NAT qui réécrit les ports (poste de travail, Docker Desktop), l'opérateur appelle l'adresse enregistrée : donner l'adresse et le port qu'il voit (le `received` et le `rport` de sa réponse au REGISTER), pas le port du socket.
2. **Le pare-feu.** Ouvrir `TRUNK_PORT/udp` aux seules adresses de l'opérateur (celles qu'il publie pour son trunk), pas à tout Internet : OpenSIPS refuse déjà (403) ce qui vient d'une autre adresse hors d'un appel avec l'opérateur, mais rien ne sert de l'exposer. Dans un appel en cours, une requête d'une adresse que le trunk ne déclare pas est admise pour le côté de l'opérateur (une passerelle média qui envoie son BYE d'ailleurs) : le journal le dit (« an address the trunk does not declare »), l'ajouter à `TRUNK_SOURCES`. Le son de l'opérateur arrive sur la plage RTP de rtpengine (`30000-30999/udp`), déjà ouverte : environ 4 ports par appel, gardés 30 s après sa fin, soit quelque 200 appels à la fois, **appels internes compris** : un appel entre deux navigateurs passe aussi par rtpengine. rtpengine ne peut pas en réserver aux urgences. Le plafond d'appels simultanés de l'organisation (20 par défaut) leur garde la place face aux appels extérieurs seulement : les appels internes n'ont aucun plafond, et au-delà de quelque 200 appels en tout, un appel de plus (une urgence comprise) n'aurait pas de son. Relever ce plafond au-delà de 150, ou attendre plus de 150 appels internes à la fois, demande d'élargir la plage (`RTPENGINE_PORT_MAX` dans `compose.yml`) et le pare-feu. `init.sh` le rappelle, et prévient si `ufw` est actif sans ouvrir la plage.
3. **Le trunk dans `.env`** (lu au démarrage de la passerelle, seulement quand aucun trunk n'est en base ; ensuite, l'API d'administration fait foi) :

   | Variable | Sens |
   |---|---|
   | `TRUNK_DOMAIN` | le domaine SIP de l'opérateur ; sans lui, pas de trunk |
   | `TRUNK_AUTH` | `register` (par défaut : identifiant et mot de passe, la machine s'enregistre) ou `ip` (l'opérateur reconnaît l'adresse de la machine) |
   | `TRUNK_USERNAME`, `TRUNK_PASSWORD` | l'identifiant et le mot de passe du trunk (`register`) ; le mot de passe est gardé chiffré par `SECRETS_KEY` et n'est jamais rendu par l'API. Une fois le trunk en base (le premier démarrage), retirer `TRUNK_PASSWORD` du `.env` : la passerelle le rappelle tant qu'il y est |
   | `TRUNK_REALM`, `TRUNK_REGISTRAR`, `TRUNK_EXPIRES` | le realm du défi (sinon celui que l'opérateur nomme), le serveur d'enregistrement (sinon le domaine), la durée d'enregistrement en secondes. Donner le realm : sans lui, OpenSIPS garde le mot de passe en clair dans sa base (tables `trunks` et `registrant`) pour répondre au défi, avec lui seulement son empreinte (HA1) |
   | `TRUNK_PROXIES` | les serveurs de l'opérateur, dans l'ordre, séparés par des virgules (`hôte[:port]`) ; le domaine par défaut. Le premier reçoit les appels tant qu'il répond aux OPTIONS (trois sondes sans réponse : hors service jusqu'à la suivante qui répond) ; un appel passe au suivant s'il ne répond rien ou répond 5xx avant de sonner (180 ou 183 ; son 100 Trying ne compte pas), jamais après (le correspondant serait appelé deux fois) ; une redirection (3xx) n'est pas suivie |
   | `TRUNK_SOURCES` | les autres adresses IPv4 d'où l'opérateur appelle (ses SBC d'appels entrants), quel que soit `TRUNK_AUTH` ; reconnues seulement, aucun appel ne leur est jamais envoyé |
   | `TRUNK_ALLOWED` | ce que le trunk appelle, séparé par des virgules parmi `fixed`, `mobile`, `freephone`, `standard-rate`, `overseas`, `international` ; `fixed,mobile,freephone,standard-rate` par défaut. Les urgences sortent quoi qu'il dise, les numéros surtaxés jamais ; `international` demande `TRUNK_COUNTRIES` |
   | `TRUNK_COUNTRIES` | avec `international` (et seulement avec lui) : les indicatifs des pays appelés, séparés par des virgules (`44,32,49`), jamais le monde entier ; ni `33`, ni l'outre-mer (`overseas`), ni un indicatif d'aucun pays (satellites, taux majoré international : jamais appelés). Un indicatif n'ouvre que les numéros géographiques, mobiles et gratuits du pays, jamais ses tranches surtaxées, à coût partagé ou personnelles connues (Royaume-Uni 9, 70, 84, 87 ; Allemagne 900, 137, 180… ; États-Unis 900, 976…). Le plan nord-américain se liste par zone : `1` ouvre les États-Unis et le Canada seulement, `1876` la Jamaïque, `1809` la République dominicaine… |
   | `TRUNK_CODECS` | `PCMA,PCMU` par défaut (G.711) : l'opérateur ne se voit offrir que ceux-là, dans l'ordre où le navigateur les offre ; rtpengine fait le pont avec le chiffrement du navigateur, sans transcodage (un opérateur qui ne parle que G.729 ne convient pas) |
   | `TRUNK_NUMBER_FORMAT` | comment l'opérateur écrit les numéros : `e164` (`+33199000100`, par défaut), `e164-no-plus` (`33199000100`), `international-00` (`0033199000100`) ou `national` (`0199000100`) |
   | `TRUNK_ASSERT_IDENTITY` | `1` pour ajouter un `P-Asserted-Identity` au numéro présenté |
   | `TRUNK_DEFAULT_NUMBER` | le numéro présenté par un poste sans numéro direct (E.164), urgences comprises |
   | `TRUNK_DIDS` | les numéros directs, séparés par des virgules : `+33199000100..+33199000109=last:3` (chaque numéro fait sonner le poste de ses 3 derniers chiffres), `+33199000200=500` (un numéro vers un poste attribué ou un groupe existant). Une plage dont les derniers chiffres feraient un numéro d'urgence ou un autre numéro court (`+33199000100..+33199000199=last:3` contient 112, 114, 115…) est refusée : la découper autour |
   | `TRUNK_FALLBACK_TARGET` | le repli des numéros directs : un poste attribué ou un groupe (`500`), qui sonne quand un appel de l'opérateur n'est pas pris (sans réponse, occupé partout, personne de joignable). Jamais après un refus (603), un « ne pas déranger » ni un groupe qui a refusé, jamais pour un numéro de plage que personne n'a (404). Le numéro sonne 60 s, puis le repli 60 s : 120 s en tout. Aucun numéro extérieur n'est appelé par la plateforme (ni renvoyé à l'opérateur) : un renvoi vers un mobile se programme chez l'opérateur (espace client OVHcloud), le seul qui marche aussi quand le trunk ou l'accès Internet tombe. Y régler **le renvoi sur indisponibilité seulement**. Un renvoi sur non-réponse chez l'opérateur passerait avant le repli s'il est réglé à moins de 120 s, et la durée maximale d'une sonnerie sur son réseau n'est pas connue : ne le régler qu'après l'avoir essayé sur la ligne, et à plus de 120 s. L'automatiser est pour l'étape 10 |
   | `TRUNK_ID`, `TRUNK_NAME` | l'identifiant (`operator` par défaut) et le nom affiché du trunk |
   | `TRUNK_MAX_CALL_SEC` | (OpenSIPS) la durée au bout de laquelle un appel avec l'opérateur est raccroché des deux côtés, `14400` (4 h) par défaut, de 60 à 86400 ; jamais un appel d'urgence |
   | `TRUNK_MIN_CALL_SEC` | (OpenSIPS) l'appel le plus court qu'un plafond de minutes laisse passer : `60` par défaut, de 1 à 600. Avec moins de minutes restantes (sa part, voir plus bas), l'appel est refusé plutôt que coupé aussitôt |
   | `CALL_PING_SEC` | (OpenSIPS) toutes les combien de secondes le téléphone d'un appel avec l'opérateur est interrogé (un OPTIONS dans l'appel) : `30` par défaut, de 5 à 300. Un téléphone qui ne répond plus fait raccrocher l'appel ; jamais pour un appel d'urgence |
   | `CALL_PING_TIMEOUT_SEC` | (OpenSIPS) combien de temps cet OPTIONS attend sa réponse : `15` par défaut, de 5 à 60. Le premier sans réponse raccroche (OpenSIPS ne compte pas les échecs) : un téléphone muet moins longtemps garde son appel, un téléphone parti est découvert en `CALL_PING_SEC` + `CALL_PING_TIMEOUT_SEC` au plus |

   Par exemple, avec les numéros que l'ARCEP réserve à la fiction :

   ```bash
   TRUNK_LISTEN_IP=10.0.0.5
   TRUNK_DOMAIN=sip.operator.example
   TRUNK_USERNAME=0033199000100
   TRUNK_PASSWORD=...
   TRUNK_REALM=sip.operator.example
   TRUNK_DEFAULT_NUMBER=+33199000100
   TRUNK_DIDS=+33199000100..+33199000109=last:3
   ```

   puis `docker compose up -d --wait`. `docker compose logs opensips` montre l'enregistrement et les sondes.
4. **Ensuite, dans l'app** (Administration > Trunks et Numéros directs, qui montre aussi si le trunk est enregistré et ses serveurs joignables) **ou par l'API** (un administrateur, avec son jeton d'accès) : `GET`, `PUT` ou `DELETE` `https://<domaine>/api/v1/admin/trunks/<id>` et `/api/v1/admin/dids/<id>` (le corps de `PUT` reprend les champs ci-dessus : `auth`, `domain`, `proxies`, `sources`, `username`, `password`, `realm`, `codecs`, `numberFormat`, `defaultNumber`, `allowed`, `countries`, et `default: true` pour en faire le trunk par défaut, qu'un `PUT` sans `default` garde tel quel ; pour un numéro direct `trunkId`, `first`, `last`, et `target` ou `suffixDigits`). Un `PUT` sans `password` garde l'ancien. OpenSIPS ne se réenregistre que si le trunk a changé ; s'il ne recharge pas ce qui a changé, la requête échoue (502) et rien n'est gardé à moitié. Le trunk par défaut ne se supprime pas, et `default: false` ne lui retire pas sa marque (409), tant qu'un autre existe : en désigner un autre d'abord. Chaque trunk et chaque numéro direct peut avoir son `fallbackTarget` (un poste attribué ou un groupe ; celui du numéro direct d'abord, jamais sa propre cible). Les droits et plafonds : section suivante.

## Droits, plafonds et repli (étape 6b)

Bornés dès l'installation, sans rien régler (ADR 0017) : par personne, **2 appels vers l'extérieur à la fois et 300 minutes par jour** ; pour l'organisation, **20 appels à la fois et 3000 minutes par jour** ; l'international seulement si le trunk l'ouvre (`TRUNK_ALLOWED`, `TRUNK_COUNTRIES`) ; un appel raccroché au bout de 4 h en France, 1 h vers l'étranger et l'outre-mer ; des seuils d'alerte et de refus sur le rythme des appels (par minute, par jour, à la suite vers un même numéro). Les jours et les mois sont ceux de Paris. Les urgences sont hors de tout droit, plafond ou seuil, et ne comptent dans aucun. L'outre-mer (La Réunion, Mayotte, les Antilles…), même composé en 0262 ou 0269, a les seuils de l'étranger : un avertissement au 3e appel dans la minute, un refus (`fraud`) au 6e ; un avertissement au 5e appel à la suite vers le même numéro, un refus au 15e ; 20 et 60 tentatives par jour. Les tentatives refusées et sans réponse comptent : rappeler six fois dans la minute un numéro occupé de La Réunion se fait refuser. Les relever pour une organisation qui appelle souvent l'outre-mer (`fraud.international`, ci-dessous).

Un plafond de minutes se partage entre les appels en cours : chaque appel reçoit à son départ sa part de ce qui reste (le reste divisé par les appels en cours plus lui, tout le reste s'il est seul, jamais plus que 4 h en France et 1 h ailleurs), et il est raccroché quand elle est épuisée. Ce qu'un appel a reçu lui reste réservé jusqu'à sa fin : un second appel de la même personne pendant le premier est refusé s'il ne reste rien, même si le premier raccroche bientôt (comme un forfait prépayé) ; un plafond relevé pendant un appel ne l'allonge pas (le suivant en profite), un plafond baissé ne le coupe pas. Un appel qui ne trouverait pas `TRUNK_MIN_CALL_SEC` secondes est refusé. Si les règles ne peuvent pas être lues à temps (base lente ou arrêtée), l'appel est refusé avec sa raison (503, l'app le dit), jamais laissé passer sans contrôle ; une urgence ne les lit jamais.

Pour les relever ou les lever, dans l'app (Administration > Droits d'appel, Plafonds et seuils) ou par l'API (un administrateur) : `GET` et `PUT` `/api/v1/admin/outbound`. `profiles` : `id`, `allowed` parmi les classes du trunk (vide : appels internes seulement) et ses `caps` (`concurrent`, `dailyCalls`, `dailyMinutes`, `monthlyCalls`, `monthlyMinutes`) ; `assignments` : `userId` et `profileId` ; `policy` : `defaultProfile`, `userCaps` (les plafonds de ceux sans profil), `caps` (ceux de l'organisation) et `fraud` (les seuils `national` et `international`). Un plafond absent garde sa valeur par défaut, `null` le lève (aucun plafond) : `{"policy": {"caps": {"concurrent": 40, "dailyMinutes": 6000}, "userCaps": {"dailyMinutes": null}}}`. La réponse donne les valeurs par défaut dans `defaults`, et la `version` du réglage : renvoyée avec un `PUT`, elle le fait refuser (409 `OUTBOUND_STALE`) si le réglage a changé depuis sa lecture (un script qui ne l'envoie pas remplace tout, comme avant). 32 profils au plus (400 `PROFILE_LIMIT`). `PUT` `/api/v1/admin/outbound/users/<id>` (`profileId`, ou `null`, et la `version` lue, refusée comme pour le réglage entier ; un script peut ne pas l'envoyer) pour une personne ; la réponse donne le réglage entier qu'il fait (ce qu'un autre administrateur a changé entre-temps compris) et sa `version`. La migration 011 ajoute l'index des alertes à traiter ; une base de test qui a appliqué une 010 de la branche avec cet index le garde.

Les alertes (plafond atteint, seuil franchi, numéro hors des droits, urgences à la suite depuis un même poste, essais de PIN et appels à la fois vers les salles) : dans l'app (Administration > Alertes, où un administrateur les acquitte) ou `GET` `/api/v1/admin/alerts`, la dernière répétée d'abord (une attaque qui dure des jours reste en tête), par pages (`limit`, puis `before` = le `next` de la page précédente), filtrables par `kind`, `param` et `state` (`open` ou `acknowledged`) ; `POST` `/api/v1/admin/alerts/<id>/acknowledge` avec `{"lastAt": "…", "count": 3}`, le `lastAt` et le `count` de l'alerte telle qu'elle a été lue, en acquitte une (qui et quand sont gardés ; une répétition après ouvre une nouvelle alerte) ; si elle s'est répétée depuis, rien n'est acquitté (409 `ALERT_CHANGED`) : relire, puis acquitter ce qui a été vu. Une alerte qui se répète est comptée dans la même (`count`, `lastAt`, ses champs ceux de la dernière fois) tant qu'elle revient dans l'heure ; `first` donne la valeur et le numéro de la première fois. Gardées 90 jours. Le journal de la passerelle ne nomme ni le numéro appelé ni la personne : le poste y est une empreinte à clé (un HMAC avec une clé tirée de `SECRETS_KEY`), qui le désigne d'une ligne à l'autre sans qu'on puisse le retrouver en essayant tous les postes ; sans `SECRETS_KEY`, le poste n'y est pas.

OpenSIPS garde les appels en cours dans sa base : redémarré (mise à jour, plantage), il les reprend avec leur durée maximale et leur CDR. Un appel qui sonnait au moment d'un plantage, ou décroché depuis moins de 5 s, est perdu ; les minutes qui lui étaient réservées sont rendues au redémarrage. Un appel d'urgence repris ne dure plus que 2 h au plus. Les compteurs des seuils de rythme repartent de zéro au redémarrage ; les plafonds, tenus en base, non.

`OPENSIPS_SHM_MB` règle la mémoire qu'OpenSIPS réserve aux appels et aux enregistrements (128 Mo par défaut) : ce qu'elle tient et quand un appel est refusé, dans [CONFIGURATION](../../docs/CONFIGURATION.md).

Ce qui vient des leçons du POC sur une ligne réelle ([ARCHITECTURE §13](../../docs/ARCHITECTURE.md)) : un socket pour le trunk, à part de celui des téléphones ; des OPTIONS toutes les 15 s vers chaque serveur de l'opérateur, qui gardent ouvert le passage du NAT ; aucune adresse externe déclarée par défaut (une leçon apprise avec un B2BUA : avec OpenSIPS, qui fait du Record-Route, le BYE de l'opérateur est à vérifier, point 1). Un appel dont le téléphone a disparu (onglet fermé ou rechargé, ordinateur en veille, réseau perdu) est raccroché avec l'opérateur dès que ce téléphone ne répond plus aux OPTIONS qu'OpenSIPS lui envoie dans l'appel (`CALL_PING_SEC`) ; la connexion de l'app à la passerelle n'y est pour rien (une seconde fenêtre, un téléphone SIP sans l'app, une passerelle redémarrée ne raccrochent rien). Vers l'opérateur ne partent que les en-têtes qu'un appel demande : rien de ce qu'un téléphone pourrait dire de l'identité, de la facturation ou du routage (`Diversion`, `P-Charge-Info`, `Privacy`…). Le `Contact` qu'un téléphone donne à l'opérateur ne porte ni le poste ni le jeton d'un navigateur, seulement son adresse ; le `Via` d'un navigateur n'est pas caché. Un 112 que le trunk de l'appelant refuse repart par le trunk par défaut. Rien n'a encore été vérifié contre un vrai trunk OVHcloud : le premier pilote le fera (la forme de ses INVITE, son realm, ses adresses, sa façon d'acheminer les urgences).

## Meet par téléphone (étape 8)

Désactivé par défaut : le kit ne contient ni LiveKit ni LiveKit SIP, OpenSIPS n'ouvre pas de socket pour LiveKit SIP et 8000 n'est le numéro de personne. Pour rejoindre les salles d'un Meet de La Suite numérique par téléphone, avec un LiveKit SIP qui ne voit qu'OpenSIPS (ADR 0018) :

- OpenSIPS : `MEET_SIP` (l'adresse `ip:port` de LiveKit SIP, seule entendue sur son socket), `MEET_LISTEN_IP` et `MEET_PORT` (le socket, sur la boucle locale par défaut : une adresse de la machine si LiveKit SIP est ailleurs), `MEET_NUMBER` (le numéro d'accès, 8000 par défaut), `MEET_SIP_USER` et `MEET_SIP_PASSWORD` (le compte dont LiveKit SIP répond au défi pour les appels des salles : `openssl rand -hex 24`, 12 caractères au moins), `MEET_PIN_TRIES` (les essais de PIN en 10 minutes après lesquels un appelant est refusé, 10 par défaut ; un essai : un appel au numéro d'accès que LiveKit SIP prend, réussi ou non), `MEET_PIN_TRIES_ALL` (les essais de tous les appelants en 10 minutes qui lèvent une alerte, 300 par défaut ; personne n'est refusé pour les essais des autres), `MEET_CALLS_PER_CALLER` (les appels d'un appelant à la fois vers le numéro d'accès, 2 par défaut), `MEET_CALLS_ALL` (ceux de tous les appelants, 100 par défaut, refusés au-delà avec une alerte), `MEET_MAX_CALL_SEC` (la durée maximale d'un appel avec LiveKit SIP, d'une salle ou vers le numéro d'accès, 7200 s par défaut ; une conférence née d'un appel entre deux postes aussi), `DB_MAX_ASYNC_CONNECTIONS` (les connexions à la base de chaque processus SIP pour ses lectures asynchrones, 8 par défaut : `max_connections` de PostgreSQL, 200 dans ce kit, doit en tenir dix fois autant avec celles de la passerelle ; OpenSIPS l'écrit au démarrage s'il en manque).
- Passerelle : `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` (le serveur LiveKit de Meet), `MEET_INBOUND_ADDRESSES` (l'adresse d'où OpenSIPS appelle LiveKit SIP ; obligatoire, la passerelle ne démarre pas sans), `MEET_OUTBOUND_ADDRESS` (le socket ci-dessus, `ip:port`), les mêmes `MEET_SIP_USER`, `MEET_SIP_PASSWORD`, `MEET_NUMBER` et `MEET_MAX_CALL_SEC` ; `MEET_DIALIN_NUMBERS` pour montrer un numéro public plutôt que 8000. `MEET_URL`, `MEET_CLIENT_ID` et `MEET_CLIENT_SECRET` laissent Meet décider des salles et des PIN ; sans eux, la passerelle nomme elle-même ses salles et n'en prend pas d'autres.
- LiveKit SIP et le serveur LiveKit : leur niveau de journal à `warn` (`logging.level`), ou leurs journaux d'accès restreint. Au niveau `info`, LiveKit SIP écrit le PIN tapé, bon ou mauvais, et le serveur LiveKit chaque règle de salle que la passerelle crée, son PIN compris. Toute clé de l'API de LiveKit avec le droit d'administration SIP (celle de la passerelle, celle de Meet) lit tous les PIN (`ListSIPDispatchRule`) : à garder comme un mot de passe. LiveKit SIP parle à OpenSIPS sur un réseau privé (ou un tunnel chiffré) : le défi de son compte passe en UDP clair.
- Webhooks du serveur LiveKit (étape 8b) : ajouter `https://<passerelle>/api/v1/webhooks/livekit` à ses `webhook.urls` (LiveKit en accepte plusieurs, à côté de celle de Meet). LiveKit signe toutes ses `webhook.urls` avec une seule `webhook.api_key` : quand celle de Meet y est déjà, garder sa clé et la donner à la passerelle par `LIVEKIT_WEBHOOK_API_KEY` et `LIVEKIT_WEBHOOK_API_SECRET` (les deux ou aucune), ou donner à Meet et à la passerelle une même clé du serveur LiveKit ; sans elles, la passerelle vérifie la signature avec `LIVEKIT_API_KEY` et `LIVEKIT_API_SECRET`, et refuse (401) des webhooks signés d'une autre clé. Changer la `webhook.api_key` d'un serveur où Meet lit ses webhooks demande de vérifier d'abord quelle clé Meet attend (non vérifié ici). Ils disent à la passerelle qu'une salle d'appel est finie (son enregistrement part aussitôt) et que la personne qui a fait une conférence l'a quittée alors qu'un numéro du réseau public y reste à son nom (la salle se termine). Sans eux, la passerelle regarde toutes les 15 s si cette personne est encore dans ses conférences, mais seulement pour celles faites depuis son dernier démarrage, et l'enregistrement d'une salle finie part au prochain comptage de ses salles. La pile de dev et de CI les configure (`docker/docker-compose.sip.yml`, `LIVEKIT_WEBHOOK_URL`).
- Alerte « Accès aux salles par téléphone » (Administration > Alertes) : `MEET_PIN_TRIES_ALL` essais de PIN en 10 minutes, tous appelants confondus, ou plus de `MEET_CALLS_ALL` appels à la fois vers le numéro d'accès ; quelqu'un essaie des PIN en changeant de numéro présenté. Seuls les appels au-delà de `MEET_CALLS_ALL` sont refusés : à surveiller, et au besoin retirer le numéro direct qui vise le numéro d'accès.
- Depuis l'extérieur : un numéro direct qui vise le numéro d'accès (Administration, Numéros directs : le numéro d'accès pour destination).

Un appel d'une salle part au nom du poste de la personne qui l'a demandé, avec ses droits, ses plafonds et son numéro direct ; jamais une urgence. OpenSIPS ne le prend qu'avec l'autorisation que la passerelle a écrite pour cet appel (`dial_out_grants`, usage unique, 30 s) : le compte de LiveKit SIP, que LiveKit rend à quiconque a une clé de son API, n'y suffit pas. L'appelé voit « Meet (nom de la personne) », le CDR porte `via = meet`. Rien de cela n'a été vérifié contre une instance de Meet : seulement contre LiveKit et LiveKit SIP en CI. À vérifier au premier pilote : l'adresse que rtpengine annonce à LiveKit SIP quand il a une interface privée et une publique (`RTPENGINE_INTERFACE`).

## Webhooks (étape 10a)

Les outils de l'organisation (CRM, supervision, ticketing) s'abonnent aux événements de la téléphonie dans l'app : Administration > Webhooks, ou par l'API (`/api/v1/webhooks`, voir le [README](../../README.md)). L'administrateur y déclare d'abord les domaines autorisés, puis l'adresse `https` de chaque outil et les événements qu'il veut (appels qui sonnent, décrochés, terminés, manqués, présences, trunk dégradé, trunk rétabli). Le secret de signature n'est montré qu'une fois. Les livraisons partent de la passerelle, qui doit donc pouvoir joindre ces adresses en HTTPS sortant.

- `WEBHOOK_PRIVATE_NETWORKS` : les réseaux internes qu'un webhook peut joindre, tenant par tenant (`acme=10.20.0.0/16;beta=192.0.2.0/24`, par exemple le réseau du CRM du bénéficiaire ; une liste de CIDR séparés par des virgules, sans `tenant=`, vaut pour `DEFAULT_TENANT` ; dans l'identifiant d'un tenant, `;`, `=` et `%` s'écrivent `%3B`, `%3D` et `%25`, le reste tel quel). Un tenant n'ouvre que ses réseaux, jamais ceux d'un autre. La valeur est lue strictement : un préfixe vide ou mal écrit (`10.20.0.0/`, `/8/30`, `/0x8`), un nom, un réseau plus large qu'un /8 en IPv4 ou un /16 en IPv6, ou un tenant sans réseau empêchent la passerelle de démarrer. De l'IPv4 écrit en IPv6 vaut l'IPv4 qu'il désigne (`::ffff:10.20.0.0/112` est `10.20.0.0/16`) ; une entrée IPv6 qui contient `::ffff:0:0/96` (`::/16`) ou touche `::/96` et `64:ff9b::/96` est refusée. La boucle locale, le lien local et les adresses de métadonnées des nuages (`169.254.169.254`, `100.100.100.200`, `fd00:ec2::254` ; `168.63.129.16` est refusée même hors de tout réseau ouvert) restent fermés dans un réseau ouvert plus large : seule une entrée qui est dans leur plage les ouvre. Au démarrage, le journal de la passerelle dit les réseaux ouverts à chaque tenant, et avertit pour un tenant qu'elle ne sert pas. Vide par défaut : un domaine autorisé qui résout vers une adresse privée, de boucle locale ou réservée est refusé à chaque livraison, et aucune redirection n'est suivie.
- `WEBHOOK_PORTS` : les ports qu'une adresse de webhook peut viser, séparés par des virgules, quel que soit son schéma (par défaut, celui de son schéma : 443 en `https`, 80 en `http` ; le port 0 est toujours refusé). Ajouter un port seulement pour un outil qui l'exige : un port ouvert ici l'est pour tous les tenants.
- `WEBHOOK_DENY_NETWORKS` : les adresses publiques de la plateforme qu'un webhook ne doit jamais joindre, même dans un réseau ouvert (son point d'entrée, ce qui fait confiance à l'adresse de cet hôte). Les adresses des interfaces de la passerelle sont toujours refusées : avec `network_mode: host`, c'est l'adresse publique de l'hôte. Les domaines autorisés sont posés par l'administrateur de l'organisation : ils ne protègent pas la plateforme, ces deux variables si. Avec `MULTI_TENANT=1`, un trunk ne peut pas viser ces adresses non plus : la liste contient alors aussi les adresses publiques d'OpenSIPS, de rtpengine et de Wazo.
- Un abonné qui échoue 5 fois de suite est mis en pause (30 s, puis deux fois plus, 1 h au plus), puis désactivé après une journée d'échecs, avec une alerte dans Administration > Alertes ; il occupe au plus 2 envois à la fois, et une organisation le quart des envois d'une passerelle (4 sur 16) ; la livraison d'une organisation qui n'a rien en cours part dès qu'une place se libère.
- Les secrets sont gardés chiffrés par `SECRETS_KEY` : un `.env` avec une autre clé les rend illisibles (l'écran le dit pour chaque livraison en échec), et il faut alors tirer un nouveau secret pour chaque abonnement.
- `trunk.degraded` et `trunk.recovered` : une passerelle (celle qui tient le bail des états) relit l'état du trunk toutes les 30 s ; un serveur qui ne répond plus aux sondes, ou l'enregistrement perdu, deux relevés de suite, est dit une fois, et son retour aussi, deux relevés de suite.
- La migration 014 remet d'aplomb une base de recette qui a joué une version antérieure de la migration 013, depuis n'importe quelle tête de la branche de l'étape (`69fb72e` à `3427359`), au schéma d'une base créée à neuf : il n'y a plus à la recréer. Une passerelle qui attend le verrou des migrations le dit dans son journal toutes les 10 s.
- Le journal des livraisons est gardé 30 jours ; une livraison sans réponse 2xx est retentée 8 fois, sur environ deux heures.

## OVHcloud par son API : renvoi de repli et CDR (étape 10b)

**Non vérifié contre le vrai OVH** : le client est écrit d'après la documentation publique de l'API d'OVHcloud et testé contre un faux serveur. Au premier branchement, regarder le journal de la passerelle (`operator:`) et l'écran Trunks.

Sans ces variables, rien ne change : le renvoi se règle dans le manager d'OVH, l'historique ne connaît que ce qu'OpenSIPS a vu. Avec, la passerelle tient le renvoi de repli de chaque ligne du trunk chez OVH et rapproche ses CDR de l'historique (ADR 0021).

1. Créer une application pour la plateforme : <https://eu.api.ovh.com/createApp/> (`ca.api.ovh.com` au Canada, `api.us.ovhcloud.com` aux États-Unis). Elle donne une clé d'application et son secret.
2. Demander un jeton consommateur avec les seuls droits que la passerelle utilise, bornés au groupe de facturation (`<groupe>`, tel que le manager le nomme). Ouvrir ensuite la `validationUrl` de la réponse, se connecter au compte OVH qui a les lignes et choisir une durée de validité. Le `consumerKey` de la réponse est le jeton :

   ```sh
   curl -sS -X POST https://eu.api.ovh.com/1.0/auth/credential \
     -H "X-Ovh-Application: <clé d'application>" -H 'Content-Type: application/json' \
     -d '{"accessRules": [
       {"method": "GET", "path": "/telephony/<groupe>/line/*/options"},
       {"method": "PUT", "path": "/telephony/<groupe>/line/*/options"},
       {"method": "GET", "path": "/telephony/<groupe>/service/*/voiceConsumption"},
       {"method": "GET", "path": "/telephony/<groupe>/service/*/voiceConsumption/*"},
       {"method": "GET", "path": "/telephony/<groupe>/service/*/previousVoiceConsumption"},
       {"method": "GET", "path": "/telephony/<groupe>/service/*/previousVoiceConsumption/*"}
     ]}'
   ```

   - `previousVoiceConsumption` : les appels du mois de facturation précédent. Ils sont lus tant que la fenêtre de 48 h commence moins d'un jour après le 1er du mois, soit pendant les 72 h environ qui suivent le changement de mois.
   - **Risque résiduel du `PUT`** : OVH ne borne pas un droit à certains champs. Un jeton qui fuit permet donc d'écrire toutes les options des lignes du groupe, et pas seulement les renvois que la passerelle écrit (`forwardBackup*`, `forwardNoReply*`). Il permet par exemple un renvoi inconditionnel vers un numéro surtaxé, ou un autre numéro présenté.
   - Pour limiter ce risque, garder le jeton dans le seul `.env` de la passerelle et choisir une durée de validité courte, **30 jours** au pilote. Le renouveler avant son terme : un jeton expiré lève une alerte « Opérateur des trunks » au deuxième relevé refusé (Administration > Alertes).
   - Révoquer un jeton qui a pu fuir, dans le manager (« Mes applications ») ou par `DELETE /me/api/credential/<id>`.

3. Dans le `.env` (jamais ailleurs : ni en base, ni dans un dépôt), puis `docker compose up -d gateway` :

   | Variable | Valeur |
   |---|---|
   | `OVH_APPLICATION_KEY`, `OVH_APPLICATION_SECRET` | la clé de l'application et son secret |
   | `OVH_CONSUMER_KEY` | le jeton consommateur |
   | `OVH_BILLING_ACCOUNT` | le groupe de facturation de la téléphonie, tel que le manager le nomme |
   | `OVH_ENDPOINT` | `ovh-eu` (par défaut), `ovh-ca` ou `ovh-us`, rien d'autre (pas d'URL) |

   - Les quatre premières variables vont ensemble, ou aucune. Une partie seulement empêche la passerelle de démarrer, en nommant ce qui manque. `OVH_ENDPOINT` seul aussi, de même qu'une autre valeur que les trois entrées d'OVH.
   - Le journal du démarrage dit le groupe de facturation servi, jamais une clé.
   - **Migration** : au premier démarrage avec l'étape 10b, la base gagne la table des CDR et des index sur l'historique (`015`), puis une colonne calculée du numéro distant en E.164, et les tables des effacements et des changements de mains des numéros (`016`). Sur un gros historique, cette colonne réécrit la table `call_history`, et les index de `015` sont créés sans `CONCURRENTLY`. Les écritures de l'historique attendent pendant ce temps : faire la mise à jour hors des heures d'appels.
4. Dans Administration > Trunks, modifier le trunk :
   - « Lignes chez l'opérateur » : les noms de service des lignes dans le manager, `0033…`.
   - Puis « Tenir le renvoi de repli chez l'opérateur ». L'écran lit d'abord ce qui est réglé sur ces lignes chez OVH et le montre. Il demande de cocher « Remplacer ce qui est réglé chez l'opérateur » avant d'enregistrer. Une ligne ajoutée plus tard à ce trunk passe par la même lecture et la même case.
   - Le numéro de repli : jamais un numéro direct de la plateforme, ni une ligne ou le numéro d'un trunk ; et une ligne ou le numéro d'un trunk n'est jamais le numéro de repli d'un autre trunk.
   - Le renvoi sur indisponibilité et/ou sur non-réponse après plus de 120 s (le numéro direct puis son repli intérieur sonnent d'abord, 60 s chacun).
   - Une ligne n'a qu'un renvoi : deux trunks qui en demandent deux sur la même ligne sont refusés (409).
   - L'écran dit pour chaque ligne chaque renvoi posé chez OVH, tel qu'il est (vers un numéro, la messagerie…), et quand il a été remis après un changement dans le manager.
   - La passerelle relit la ligne après l'avoir écrite. Si OVH n'a pas gardé le réglage (un délai refusé ou arrondi), l'écran le dit et rien n'est réécrit avant le prochain enregistrement du trunk.
   - Décoché, la passerelle n'écrit plus rien chez OVH : ce qui est posé reste, et l'écran le dit. « Retirer le renvoi chez l'opérateur » (avec confirmation) l'enlève des lignes, de même que la suppression du trunk, ou le retrait d'une ligne de la liste. Le bouton reste là tant qu'une ligne du trunk a été lue avec un renvoi.
   - Un retrait qu'OVH n'a pas encore pris (OVH ne répond pas) est gardé en base et retenté à chaque relevé, même pour un trunk supprimé, jusqu'à relire la ligne comme avant la plateforme. L'écran dit « pas encore retiré » et liste ces retraits dans « Relevés de l'opérateur », chacun avec un bouton « Abandonner ».
   - Le retrait remet les renvois qu'OVH avait avant que la plateforme prenne la ligne (vers un numéro, la messagerie, un fax), quand elle les a lus et que les règles le permettent : jamais vers un numéro de la plateforme, ni vers un numéro que le trunk n'appelle pas. Sinon la confirmation dit qu'ils ne seront pas remis. Il ne touche pas à une ligne changée dans le manager depuis : elle reste telle quelle, avec une alerte. Une ligne qu'OVH ne connaît plus trois relevés de suite est abandonnée, avec une alerte ; une autre alerte dit un retrait dû depuis plus d'un jour. Les retraits des 7 derniers jours sont listés avec ce qu'ils sont devenus.

Ensuite, toutes les 10 minutes, la passerelle qui tient le bail des états fait un relevé. Sans `SECRETS_KEY`, il n'y a pas de bail : chaque passerelle fait les siens. Ce qu'un administrateur enregistre, retire ou lit chez OVH part de la passerelle qui reçoit sa demande ; la configuration des trunks est relue juste avant et juste après chaque écriture chez OVH :
- Elle relit les renvois de chaque ligne, et les remet s'ils ont été changés.
- Elle lit les CDR des 48 dernières heures, ligne par ligne : une ligne en erreur n'empêche pas de lire les autres, et l'écran dit laquelle.
- Ce qu'elle sait est en base : toutes les passerelles le montrent pareil, et il est gardé après un redémarrage.

Ce que l'on voit ensuite :
- Les Récents montrent « Confirmé par l'opérateur » sur un appel rapproché, et « Reçu par l'opérateur seul » pour un appel qu'OVH a eu pendant une panne. Un tel appel qu'OVH a renvoyé au numéro de repli est manqué, « Renvoyé au numéro de repli ». Un appel d'avant un effacement de l'historique n'y revient jamais, ni dans celui du titulaire suivant d'un numéro direct réattribué.
- La section « Relevés de l'opérateur » de l'écran Trunks donne le taux de rapprochement des 7 derniers jours, sur les appels que la plateforme aurait dû avoir : les appels reçus pendant une panne, les renvois, les appels effacés avec un historique et les illisibles n'y comptent pas. Elle relit OVH à la demande, 2 fois par minute pour l'organisation, quelle que soit la passerelle qui reçoit la demande ; un relevé qui échoue est dit comme tel (502 ou 504 `OPERATOR_ROUND`).
- Une alerte « Opérateur des trunks » est levée une fois, quand cela se produit : OVH refuse les clés ou leurs droits au deuxième relevé de suite, ou le taux passe sous 99 % (FR-D4, dès 20 appels comptés). Acquittée, elle ne revient qu'après un retour au-dessus.
- `trunk.degraded` et `trunk.recovered` disent alors où vont les appelants pendant la panne (`fallback` : `on_unavailable` et `on_no_answer`, vers un numéro, la messagerie…, sans le numéro).

La passerelle ne bascule rien à la panne : c'est le renvoi sur indisponibilité d'OVH qui le fait, même passerelle arrêtée. Les CDR sont gardés 90 jours. Ce qui sert à ne pas remettre un appel effacé (heures des appels effacés des 52 dernières heures, avec une empreinte à clé du numéro distant tirée de `SECRETS_KEY`, effacements datés, changements de titulaire d'un numéro) est gardé 4 jours, puis purgé toutes les heures, même sans clés OVH ; un départ de l'organisation efface aussi le sien, pas un changement de poste. Un CDR plus vieux que ces 4 jours, pas encore rapproché (un relevé arrêté plusieurs jours), n'entre dans l'historique de personne.

## Exploiter

| Quoi | Comment |
|---|---|
| État et journaux | `docker compose ps`, `docker compose logs -f gateway opensips` (journaux limités à 30 Mo par service) |
| Mettre à jour | `git pull && docker compose build --pull && docker compose up -d --wait --wait-timeout 600` |
| Arrêter, redémarrer | `docker compose down`, `docker compose up -d --wait` (les données restent dans les volumes) |
| Sauvegarder | `.env` (sans `SECRETS_KEY`, les secrets SIP de la base sont illisibles), et `docker compose exec -e PGPASSWORD="$(sed -n 's/^POSTGRES_PASSWORD=//p' .env)" postgres pg_dump -U twake -h 127.0.0.1 -p 54320 twake > twakephone.sql` ; en démo, le volume de Keycloak |
| Console de Keycloak (`demo`) | fermée depuis Internet ; par un tunnel : `ssh -L 8180:127.0.0.1:8180 <machine>`, puis `http://localhost:8180/auth/admin` (`admin` / `KEYCLOAK_ADMIN_PASSWORD`) |

### Deux rôles PostgreSQL

Par défaut, la passerelle se connecte avec un seul rôle, `twake`. Pour lui en donner [deux](../../docs/CONFIGURATION.md#deux-rôles-postgresql), sur un kit déjà démarré, depuis ce dossier :

```bash
app=$(openssl rand -hex 18)
owner=$(sed -n 's/^POSTGRES_PASSWORD=//p' .env)
docker compose exec -T -e PGPASSWORD="$owner" postgres psql -U twake -h 127.0.0.1 -p 54320 -v ON_ERROR_STOP=1 twake <<SQL &&
UPDATE provider_configs SET config = jsonb_set(config, '{subscriberDbUrlRef}', '"env:OPENSIPS_DB_URL"')
WHERE config->>'subscriberDbUrlRef' = 'env:DATABASE_URL';
CREATE ROLE twakephone_app LOGIN PASSWORD '$app';
SQL
cat >> .env <<ENV
DATABASE_URL=postgres://twakephone_app:$app@127.0.0.1:54320/twake
SYSTEM_DATABASE_URL=postgres://twake:$owner@127.0.0.1:54320/twake
ENV
docker compose up -d --wait gateway
```

Les mots de passe restent dans `.env`, que `init.sh` crée lisible par son seul propriétaire. Pour revenir à un seul rôle, retirer ces deux lignes de `.env` et relancer la dernière commande.

### Repartir de zéro

Un kit installé quand les comptes venaient d'un LDAP ne se met pas à jour : il repart de zéro. Avant `git pull`, l'arrêter avec `docker compose down -v`, puis supprimer `.env` et relancer `init.sh`.

Les volumes gardent les secrets du `.env` qui les a créés : la base est chiffrée avec `SECRETS_KEY`, Keycloak n'importe le royaume (et les mots de passe de démo) qu'au premier démarrage. Un nouveau `.env` sur d'anciens volumes casse donc le kit ; `init.sh` le refuse. Pour changer de domaine, ou tout recommencer :

```bash
docker compose down -v && rm .env
./init.sh <nouveau domaine> <email|internal> [--demo]
docker compose up -d --build --wait --wait-timeout 600
```

## Ce qui tourne

| Service | Écoute | Rôle |
|---|---|---|
| caddy | `:80/tcp`, `:443/tcp`, `:443/udp` (HTTP/3) | HTTPS (Let's Encrypt, ou sa propre autorité avec `TLS=internal`) ; `/api/*` vers la passerelle, `/sip` vers le WebSocket d'OpenSIPS, `/auth/*` vers Keycloak (sauf ses consoles), le reste vers l'app ; pas d'API d'administration |
| web | `127.0.0.1:8081` | l'app (fichiers, `config.json`, CSP) |
| gateway | `127.0.0.1:8080`, événements d'OpenSIPS sur un port UDP libre de la boucle | API, WebSocket des événements, comptes SIP |
| opensips | `127.0.0.1` : `8088` (WS), `8089` (WSS, certificat auto-signé, inutilisé ici), `5060/udp`, MI `8880/udp` ; le trunk sur `TRUNK_LISTEN_IP:TRUNK_PORT/udp` (`127.0.0.1:5070` par défaut) ; et un port UDP éphémère sur toutes les adresses par processus qui a envoyé un événement à la passerelle (le socket d'envoi d'`event_datagram`, que le module ne lie pas et où OpenSIPS ne lit rien ; dès le démarrage, la passerelle en levant un pour s'assurer qu'elle entend OpenSIPS) | registrar et routage ; le navigateur le joint par `wss://<domaine>/sip` |
| rtpengine | `30000-30999/udp` sur `RTPENGINE_INTERFACE` ; contrôle `127.0.0.1:22222/udp`, CLI `127.0.0.1:9900` | le son (DTLS-SRTP, ICE) |
| postgres | `127.0.0.1:54320`, mot de passe exigé | comptes SIP (`subscriber`), CDR, données de la passerelle |
| keycloak (`demo`) | `127.0.0.1:8180` | royaume `twakephone`, client `twakephone-web`, trois personnes |
| rabbitmq (`demo`) | `127.0.0.1:5672` | les événements `b2b.member.*` que lit la passerelle |
| demo-members (`demo`) | rien | publie à chaque démarrage les événements des trois personnes (`demo/members.mjs`) : Alice 101, Bob 102, Carole 103 |

Réseau hôte pour les services qui se parlent sur la boucle et pour rtpengine (les navigateurs envoient le son directement à ses ports), ports publiés sur la boucle pour Keycloak et RabbitMQ. Un de ces ports déjà pris sur la machine (un 8080 par exemple) empêche son service de démarrer : `docker compose logs <service>`. Le choix d'un seul domaine derrière Caddy est expliqué dans l'ADR 0012.

## En cas de souci

- **Pas de son.** Les ports `30000-30999/udp` ne sont pas ouverts (pare-feu de la machine et du cloud), ou `RTPENGINE_INTERFACE` ne donne pas l'adresse publique. Si le son de l'opérateur passe mais pas celui d'un navigateur du réseau local : `RTPENGINE_INTERFACE_INTERNAL` et `_EXTERNAL` (NAT, plus haut). Un réseau d'entreprise qui bloque l'UDP sortant empêche aussi le son (pas de TURN dans le pilote).
- **« Hors ligne » dans l'app, l'enregistrement SIP échoue.** `docker compose logs opensips` : le domaine doit résoudre au démarrage d'OpenSIPS, qui s'arrête sinon (« SIP_DOMAIN=… does not resolve »).
- **Le trunk ne s'enregistre pas, ou les appels vers l'extérieur échouent (503).** `docker compose logs opensips` : un 403 de l'opérateur dit un identifiant, un mot de passe ou une adresse que l'opérateur ne connaît pas ; aucune réponse, un pare-feu ou un `TRUNK_LISTEN_IP` qui n'est pas l'adresse de la machine. Un 503 `no-trunk` sur un appel sortant alors que le trunk est enregistré : l'opérateur a refusé le défi (« challenge … could not be answered » au journal : identifiant, mot de passe ou realm), ou aucun de ses serveurs ne répond aux OPTIONS. Un appel entrant refusé en 403 vient d'une adresse que le trunk ne connaît pas (`TRUNK_SOURCES`), un 404 d'un numéro qui n'est dans aucune plage de `TRUNK_DIDS`. Un appel entrant qui ne raccroche pas quand l'opérateur raccroche : son BYE va à une adresse privée (point 1, `TRUNK_ADVERTISE`), ou vient d'une adresse que le trunk ne déclare pas et ne suit pas la `Route` (« refused » au journal : l'ajouter à `TRUNK_SOURCES`). Un appel raccroché tout seul après quelques dizaines de secondes : le téléphone n'a pas répondu aux OPTIONS qu'OpenSIPS lui envoie dans l'appel (onglet en veille, réseau coupé, pare-feu qui coupe la WebSocket). Un 503 `emergency` : l'appel d'urgence n'a pas abouti, le journal dit pourquoi (« emergency call … failed »).
- **Le certificat n'est pas émis.** Le domaine ne pointe pas sur la machine, ou le port 80 est fermé : `docker compose logs caddy`.
- **Connexion refusée par la passerelle (401).** Le jeton n'a pas la bonne audience ou le bon émetteur : `JWT_ISSUER` doit être exactement l'`issuer` du fournisseur, `JWT_AUDIENCE` dans le `aud` du jeton d'accès.
- **Personne n'a de poste.** `docker compose logs gateway` : « platform events: not listening » dit que la passerelle ne joint pas RabbitMQ ou que l'échange `b2b` n'existe pas, « member event: extension refused » un poste refusé et pourquoi. Sinon, `DEFAULT_TENANT` n'est pas l'`organizationId` des événements, ou `JWT_USER_CLAIM` ne donne pas l'`uuid` du membre.

## Limites du pilote

Il sert à essayer, pas à exploiter : une seule machine, sans redondance ni supervision ; un seul tenant ; une vingtaine d'appels simultanés au plus (101 ports RTP) ; pas de TURN, donc pas de son depuis un réseau qui bloque l'UDP ; OpenSIPS et la passerelle voient toutes les connexions venir de Caddy (127.0.0.1) ; Keycloak du profil `demo` en mode développement (base H2), jamais pour de vrais comptes ; images non publiées, construites sur la machine.
