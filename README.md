# Bingo partagé

[![CI](https://github.com/Captainfl4me/bingo/actions/workflows/ci.yml/badge.svg)](https://github.com/Captainfl4me/bingo/actions/workflows/ci.yml)

Application web simple pour compléter une **grille de bingo carrée commune** (5 × 5 par défaut, de 3 × 3 à 7 × 7). Chaque participant ouvre une URL personnelle, reçoit une couleur et peut cocher/décocher ses cases. Tous voient les couleurs des autres, sans créer de compte.

## Fonctionnalités

- Grille carrée de 3 × 3 à 7 × 7 et libellés personnalisables depuis une page organisateur, avec confirmation avant toute réduction destructive.
- Administration par mot de passe d’environnement, sans identifiant ni jeton dans l’URL.
- Liens personnels longs et aléatoires, sans identifiant ni mot de passe.
- Couleur automatique et persistante, avec initiale pour rester lisible sans distinguer uniquement les couleurs.
- Couleur modifiable par chaque participant depuis son lien personnel, sans compte ni intervention de l’organisateur.
- Cochage et décochage limité au participant connecté par son lien.
- Synchronisation toutes les 2,5 secondes et après chaque action, avec rechargement si la structure des cases change.
- Notifications Web Push optionnelles, avec consentement du participant.
- Formulaires POST utilisables sans JavaScript.
- Interface responsive basée sur **Pico CSS**, servi localement, avec des cases d’au moins 44 px de large et un défilement horizontal sur les petits écrans.
- Persistance SQLite et déploiement Docker non root.
- Clôture d’une partie avec conservation de l’état final dans un historique admin.
- Archives en lecture seule pour l’admin et les participants, avec suppression contrôlée.

La détection automatique d’une ligne gagnante n’est pas incluse.

## Stack

- Node.js 22, Express 5, EJS
- SQLite / `better-sqlite3`
- Pico CSS 2 et JavaScript vanilla
- Web Push avec `web-push` et service worker
- Helmet, sessions administrateur et limitation de débit des connexions
- Tests `node:test` et Supertest

## Démarrage local

Prérequis : Node.js 22.12 ou supérieur.

```bash
npm ci
npm run dev
```

En développement sans configuration, ouvrez `http://localhost:3000/admin` et utilisez le mot de passe local `dev-admin-password-change-me`. Le formulaire ne demande aucun identifiant.

Le serveur initialise une grille 5 × 5 avec 25 textes d’exemple. Dans la page organisateur :

1. choisissez la taille de la grille (3 × 3 à 7 × 7, toujours carrée) ;
2. modifiez le titre et les libellés, puis enregistrez ;
3. ajoutez les participants (le nom est facultatif) ;
4. copiez chaque lien personnel ou tous les liens d’un coup ;
5. transmettez uniquement le lien correspondant à chaque personne.

Agrandir la grille conserve les cases et les cochages existants ; la réduire supprime définitivement les cases surnuméraires et leurs cochages après confirmation. Choisir la taille déjà active ne change ni la version ni les notifications.

Pour une configuration locale persistante :

```bash
cp .env.example .env
# Adaptez BASE_URL, ADMIN_PASSWORD, puis chargez le fichier dans votre shell :
set -a
. ./.env
set +a
DATA_DIR=./data npm run dev
```

`DATA_DIR` vaut `./data` par défaut hors Docker. Ne commitez ni `.env` ni `data/`.

## Authentification administrateur

L’administration est accessible sur `/admin` et redirige vers `/admin/login` lorsque la session est absente. Seul le mot de passe est demandé : il est lu dans `ADMIN_PASSWORD`, jamais stocké dans SQLite et jamais modifiable depuis l’interface. En production, la variable est obligatoire et le mot de passe doit contenir au moins 12 caractères. Pour le changer, modifiez l’environnement puis redémarrez l’application.

Une connexion réussie crée une session aléatoire côté serveur, valable 12 heures. Le cookie `bingo_admin_session` est limité à `/admin` et possède les attributs `HttpOnly` et `SameSite=Strict` ; il est aussi `Secure` en production HTTPS. La déconnexion révoque la session côté serveur. Les sessions étant conservées en mémoire, un redémarrage déconnecte l’administrateur, sans affecter la partie SQLite ni les liens participants.

La connexion est limitée à 10 échecs par tranche de 15 minutes et par IP. Les participants ne passent pas par cette authentification : leurs liens personnels et leurs archives en lecture seule fonctionnent comme précédemment. Les anciennes URL `/admin/<token>` ne sont plus valides.

## Terminer et revoir un bingo

Dans l’administration, **« Terminer et archiver »** fige la partie dans l’historique :

- la grille, les participants, leurs couleurs et tous les cochages sont conservés dans un instantané en lecture seule ;
- les liens personnels existants ouvrent cet état final sans permettre de nouveaux cochages ;
- la page de détail admin présente la date, la grille finale et les statistiques par participant ;
- **« Démarrer un nouveau bingo »** réinitialise la partie active sans supprimer les archives, et les anciens liens continuent d’ouvrir leur propre archive.

La page **Historique des bingos** liste toutes les archives. Chaque archive peut être supprimée depuis sa page de détail :

- supprimer une **ancienne archive** ne change pas la partie active ;
- supprimer **l’archive courante** démarre aussi un nouveau bingo et révoque les liens de l’archive supprimée.

Les instantanés ne contiennent aucun jeton en clair. Seuls des hashes SHA-256 sont conservés pour retrouver les archives associées aux anciens liens.

## Notifications push

Les notifications sont désactivées tant que les clés VAPID ne sont pas configurées. Pour les activer, générez une paire de clés depuis le dépôt :

```bash
npx web-push generate-vapid-keys
```

Renseignez ensuite `VAPID_PUBLIC_KEY` et `VAPID_PRIVATE_KEY` dans l’environnement. `VAPID_SUBJECT` doit être une URL `https:` ou une adresse `mailto:` valide. Par défaut, `BASE_URL` est utilisée lorsqu’elle est en HTTPS ; avec une `BASE_URL` HTTP sur le loopback, il faut définir explicitement `VAPID_SUBJECT`, par exemple `VAPID_SUBJECT=mailto:admin@example.fr`, sinon le démarrage est refusé. Redémarrez l’application après toute modification. La clé privée doit rester secrète et ne doit jamais être commitée.

Pour limiter les fournisseurs utilisables, définissez `PUSH_ALLOWED_ORIGINS` avec des origines HTTPS exactes ou des motifs de sous-domaines `https://*.domaine.tld`, séparés par des virgules. Par exemple, pour les fournisseurs courants :

```dotenv
PUSH_ALLOWED_ORIGINS=https://fcm.googleapis.com,https://updates.push.services.mozilla.com,https://*.push.apple.com,https://*.notify.windows.com
```

Ne conservez que les fournisseurs utilisés par vos participants. Un motif `*.domaine.tld` autorise ses sous-domaines, mais pas le domaine racine, et ne change pas le port autorisé. Il est utile notamment pour les instances Apple et les endpoints régionaux WNS d’Edge sous Windows. Les motifs ne désactivent jamais les contrôles anti-SSRF : `localhost`, les IP locales/privées et les adresses non publiques restent refusés, et chaque envoi utilise une nouvelle connexion dont la résolution DNS est filtrée contre les rebonds DNS. Cette allowlist est vérifiée à l’enregistrement et à chaque envoi. Sans allowlist, les destinations publiques restent possibles. En complément, il est recommandé de restreindre les connexions sortantes du conteneur par pare-feu ou proxy vers les fournisseurs nécessaires.

Sur la page d’une partie active, le bouton **« Activer les notifications »** apparaît si le navigateur et la configuration le permettent. Le participant doit accepter la demande de permission du navigateur et confirmer explicitement l’association de l’appareil à son lien. Un endpoint n’appartient qu’à une seule identité : s’il est déjà associé à un autre lien, un autre profil de navigateur est nécessaire. La désactivation n’est proposée qu’après confirmation de cette propriété. HTTPS est obligatoire hors loopback local ; sur iPhone et iPad, le site doit être ajouté à l’écran d’accueil.

Les participants sont notifiés lorsqu’un autre participant coche ou décoche une case, lorsque l’organisateur modifie la grille ou réinitialise les cochages, et lorsque la partie se termine. L’auteur d’un cochage ne reçoit pas sa propre notification. Les envois sont effectués en arrière-plan dans une file bornée à 100 événements, avec 5 envois simultanés maximum et une **échéance absolue de 10 secondes** : la requête est détruite à cette limite même si le service push continue à envoyer sa réponse progressivement. Les réponses sont également limitées à **64 Kio** et toute réponse plus volumineuse est interrompue. Une indisponibilité du service push ne bloque pas les actions sur la grille. Les événements devenus obsolètes après une nouvelle mutation sont ignorés. Chaque participant peut enregistrer jusqu’à 5 appareils, dans une limite globale de 1000 abonnements.

La charge Web Push est chiffrée entre le serveur et le navigateur. Le lien personnel figure uniquement dans les données utilisées pour ouvrir la grille au clic, jamais dans le texte visible de la notification. Le service worker refuse toute URL externe. Les clés sont validées avant enregistrement : `p256dh` doit contenir un point P-256 non compressé valide de 65 octets et `auth` un secret de 16 octets. Les abonnements sont liés au jeton du participant actif, avec une contrainte d’unicité globale sur l’endpoint ; les anciens doublons à la propriété ambiguë sont révoqués lors de la migration. Cette liaison par jeton empêche aussi qu’un contexte ouvert avant un reset associé un appareil au nouveau participant qui réutilise le même identifiant SQLite.

Les abonnements sont supprimés avec le participant ou lors d’un nouveau bingo, retirés lorsque le service push les signale comme expirés, et purgés après la livraison de l’événement final. Ils sont aussi purgés au démarrage d’une partie archivée et si cet événement final ne peut pas être admis dans la file. Une page déjà ouverte conserve la possibilité de vérifier et révoquer son propre abonnement sur une archive, mais pas d’en créer un nouveau ; l’activation est bloquée dans l’interface. Les suppressions tardives 404/410 ne retirent que l’ancienne génération de clés, sans effacer un renouvellement effectué pendant l’envoi. Lors de SIGINT/SIGTERM, les nouveaux événements push sont refusés, les envois déjà acceptés sont drainés puis SQLite est fermé, avec une sortie forcée après 10 secondes si l’arrêt reste bloqué.

## Docker

### Configuration

```bash
cp .env.example .env
# Renseignez BASE_URL et votre mot de passe ADMIN_PASSWORD.
```

Dans `.env`, renseignez au minimum :

```dotenv
BASE_URL=https://bingo.votre-domaine.fr
ADMIN_PASSWORD=votre-mot-de-passe-long-et-unique
TRUST_PROXY=false
```

`BASE_URL` doit être une origine HTTP(S), sans chemin. C’est elle qui est utilisée dans les liens copiés aux participants et comme origine attendue pour les POST. En production, HTTPS est obligatoire, sauf pour les tests sur `localhost`, `127.0.0.1` ou `::1`.

### Build et lancement

```bash
docker compose up --build -d
docker compose ps
docker compose logs -f bingo
```

Le fichier `compose.yaml` est un exemple pour un reverse proxy installé sur l’hôte. Il publie uniquement `127.0.0.1:3000` et conserve la base dans le volume nommé `bingo-data`.

Si votre reverse proxy est également un container, supprimez la section `ports`, attachez les deux services au même réseau Docker et utilisez `http://bingo:3000` comme cible du proxy.

Arrêt :

```bash
docker compose down
```

N’ajoutez pas l’option `-v` à `down` si vous voulez conserver la partie : cela supprimerait le volume.

### Publication sur GHCR

Lors d’un push sur `main`, le job `docker-publish` construit l’image **après succès des tests unitaires** et la publie sur GitHub Container Registry avec deux tags :

- `ghcr.io/captainfl4me/bingo:latest` ;
- `ghcr.io/captainfl4me/bingo:sha-<hash-court>` pour identifier le commit exact.

```bash
docker pull ghcr.io/captainfl4me/bingo:latest
```

Le workflow utilise automatiquement `GITHUB_TOKEN` avec la permission `packages: write` : aucun token personnel n’est à stocker dans les secrets du dépôt. Le package peut être privé lors de sa première publication ; dans ce cas, connectez-vous avec `docker login ghcr.io` et un token ayant la permission `read:packages` avant de le télécharger.

### Reverse proxy Nginx

Exemple de `location` à adapter à votre configuration existante :

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

Aucune configuration particulière de buffering n’est nécessaire : la synchronisation utilise de courtes requêtes JSON, pas de WebSocket ni de SSE. Terminez HTTPS sur le reverse proxy et redirigez HTTP vers HTTPS.

Les liens participants sont limités par jeton, mais les échecs de connexion admin sont limités par IP. Derrière un reverse proxy, indiquez dans `TRUST_PROXY` l’IP ou le réseau précis du proxy pour que la limitation admin utilise la bonne adresse client. Évitez de faire aveuglément confiance à toutes les adresses.

## Configuration

| Variable | Défaut | Rôle |
|---|---|---|
| `PORT` | `3000` | Port HTTP interne |
| `BASE_URL` | `http://localhost:PORT` | Origine publique des liens ; HTTPS exigé en production sauf loopback local |
| `ADMIN_PASSWORD` | `dev-admin-password-change-me` hors production | Mot de passe du formulaire `/admin/login` ; obligatoire et 12 caractères minimum en production |
| `DATA_DIR` | `./data`, ou `/data` dans Docker | Dossier du fichier `bingo.db` |
| `TRUST_PROXY` | `false` | Proxy de confiance Express (`true`, IP, réseau ou `false`) |
| `VAPID_PUBLIC_KEY` | vide | Clé publique Web Push ; à définir avec la clé privée |
| `VAPID_PRIVATE_KEY` | vide | Clé privée Web Push secrète ; à définir avec la clé publique |
| `VAPID_SUBJECT` | `BASE_URL` si HTTPS, sinon obligatoire | Contact `mailto:` ou URL `https:` valide ; explicite obligatoire avec une `BASE_URL` HTTP |
| `PUSH_ALLOWED_ORIGINS` | vide | Origines HTTPS exactes ou motifs `https://*.domaine.tld` autorisés pour les endpoints push, séparés par des virgules |
| `NODE_ENV` | `development` | Active les réglages de production avec `production` |

## Tests

```bash
npm test
npm run test:coverage
```

Le workflow `.github/workflows/ci.yml` exécute `npm ci` puis `npm test` sur chaque push vers `main` et chaque pull request vers `main`. Sur un push vers `main`, la publication Docker attend explicitement la réussite du job `test`.

Les tests utilisent des bases SQLite temporaires et couvrent notamment :

- les tailles de grille carrées (3 × 3 à 7 × 7), la conservation des cochages et la validation des libellés ;
- les formulaires Unicode maximaux, les limites HTTP de 32/64 Kio, les confirmations et les notifications sans doublon ;
- l’exécution des JavaScript clients, y compris les rechargements de structure et les erreurs de synchronisation ;
- la connexion admin, les cookies, l’expiration, la rotation, la déconnexion et la limitation des tentatives ;
- la conservation des cochages lors d’une modification des textes ;
- les couleurs, liens et droits de chaque participant ;
- le cochage/décochage transactionnel, l’idempotence des doublons et les resets ;
- la persistance après réouverture de la base ;
- la clôture, l’immuabilité des archives et la lecture seule des anciens liens ;
- la suppression d’une ancienne archive ou de l’archive courante ;
- la migration additive d’une base SQLite existante, y compris un fixture de `main` avec FK, archive et abonnement push ;
- la validation cryptographique Web Push, le filtrage SSRF/DNS et les quotas d’envoi ;
- les courses reset/archive, les renouvellements 404/410 et la révocation liée au jeton ;
- le drain borné des notifications lors de SIGINT/SIGTERM ;
- les réponses HTML/JSON, l’absence de fuite de jetons et des codes internes ;
- les origines HTTP/HTTPS, les requêtes intersite et les en-têtes de sécurité.

## Structure

```text
src/
  app.js                 Configuration Express et middlewares
  server.js              Démarrage et handlers de signaux
  lifecycle.js           Arrêt HTTP, drain push et fermeture SQLite
  config.js              Validation de l’environnement
  admin-auth.js          Mot de passe admin et sessions en mémoire
  db.js                  Schéma et initialisation SQLite
  game-service.js        Règles métier et transactions
  push-service.js        Abonnements, file et échéance des envois Web Push
  push-transport.js      Requêtes HTTPS, plafond des réponses et annulation
  push-security.js       Validation des IP et résolution DNS publique
  routes/                Administration et participants
  views/                 Pages et partiels EJS
  public/                Thème, JavaScript client et service worker
test/                    Tests métier et HTTP
Dockerfile               Image de production non root
compose.yaml             Exemple de déploiement
AGENTS.md                Conventions du dépôt
```

## Sécurité et limites

- Une URL personnelle est un **identifiant bearer** : toute personne qui la possède peut jouer avec cette identité. Transmettez-la uniquement à son destinataire.
- Le mot de passe admin doit rester uniquement dans `ADMIN_PASSWORD` et ne doit pas être commité. Le cookie de session est également un identifiant bearer : utilisez HTTPS et protégez les accès au navigateur administrateur.
- Les jetons participants ne sont jamais inclus dans l’état JSON public.
- Les archives ne stockent aucun jeton en clair : seuls des hashes SHA-256 sont utilisés pour retrouver les liens en lecture seule.
- `Referrer-Policy: same-origin` empêche la fuite des URL secrètes vers les sites tiers tout en permettant les formulaires POST same-origin dans Chrome.
- Lorsqu’il est présent, `Origin` doit correspondre exactement à `BASE_URL` (schéma, hôte et port). Les clients non navigateur sans `Origin` restent acceptés, mais la session admin ou le jeton participant est toujours vérifié.
- Les corps JSON sont limités à **32 Kio** sur toutes les routes. Les corps URL-encodés ont la même limite, sauf `POST /admin/grid` qui accepte jusqu’à **64 Kio** pour contenir une grille 7 × 7 avec des libellés Unicode maximaux. Toute requête au-delà de sa limite est refusée avec HTTP 413.
- Prévoyez une seule instance Node par base SQLite. Pour une installation multi-réplicas, il faudra migrer vers une base client/serveur.
- Sauvegardez le volume `/data`. Pour une copie fichier cohérente, arrêtez l’application ou utilisez un outil de backup SQLite ; une copie à chaud doit aussi tenir compte des fichiers WAL/SHM.
