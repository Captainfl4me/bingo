# Consignes pour les agents

## Projet

Bingo partagé est une application Node.js monolithique, rendue côté serveur, sans authentification des participants. Une partie active contient une grille carrée de 9 à 49 cases (5 × 5 par défaut, taille stockée dans `game_state.grid_size`), des participants avec lien secret et couleur, et leurs cochages.

- Node.js 22, CommonJS, Express 5 et EJS.
- SQLite avec `better-sqlite3` ; une seule instance d’application par base.
- Pico CSS est servi localement depuis `node_modules`, avec `src/public/css/app.css` pour le thème.
- JavaScript vanilla uniquement ; pas de framework frontend ni étape de build.
- Docker expose le port 3000 et persiste `/data/bingo.db` dans un volume.
- `.github/workflows/ci.yml` lance les tests sur `main` et les PR, puis publie sur GHCR après leur succès lors d’un push sur `main`.
- Les parties terminées sont conservées dans `snapshots` ; les liens archivés sont résolus via des hashes dans `snapshot_access`.

## Commandes

```bash
npm ci
npm run dev
npm test
npm run test:coverage
docker compose up --build
```

Dans un environnement sans Node local, les mêmes commandes peuvent être exécutées dans `node:22-bookworm-slim` en montant le dépôt sur `/app`.

## Conventions à préserver

1. **Séparation des responsabilités** : les routes HTTP restent fines ; les règles et transactions sont dans `GameService`.
2. **Échappement EJS** : utiliser `<%= ... %>` pour toute donnée utilisateur. Ne pas introduire de HTML brut ou de script inline.
3. **Secret des liens** : ne jamais inclure les jetons des autres participants dans `getPublicState()`, une page participant ou une réponse JSON. Seule la vue organisateur authentifiée reçoit les liens.
4. **Version de synchronisation** : toute mutation visible (grille, participant, cochage, reset) incrémente `game_state.version` dans la même transaction.
5. **Cochages** : utiliser `setMark()` avec l’état souhaité `marked=true|false`, une transaction immédiate et la clé primaire `(participant_id, cell_id)`. Les doublons sont idempotents et n’incrémentent pas la version ; un participant ne peut modifier que ses propres marques.
6. **Modification de la grille** : conserver les identifiants de cases par position afin de préserver les cochages lors d’un changement de libellé. `setGridSize()` suit la même règle : agrandir ajoute des cases, réduire supprime les cases surnuméraires et leurs cochages en cascade, sans toucher aux cases conservées. Une réduction demande une confirmation et un no-op n’incrémente ni la version ni les événements.
7. **Style** : conserver des libellés français, des formulaires POST avec repli sans JavaScript, des cibles tactiles d’au moins 44 px de large avec défilement horizontal si nécessaire et un affichage en colonnes fidèle à la taille de la grille (variable CSS `--grid-size`) sur mobile comme sur ordinateur.
8. **Tests** : utiliser des répertoires temporaires, jamais `data/` ou une base de production. Couvrir les régressions métier, HTTP et JavaScript client lors de chaque changement de comportement ; un simple GET de l’asset ne suffit pas.
9. **Archives** : `finalizeGame()` copie l’état dans une transaction et passe la partie en `archived`. Ne jamais stocker de jeton en clair dans `state_json` ; utiliser uniquement les hashes de `snapshot_access`. Toute modification d’une partie archivée doit être refusée avec `game_archived`.
10. **Nouveau bingo et suppression** : `resetGame()` préserve les archives et les anciens liens doivent rester en lecture seule. Supprimer une ancienne archive ne touche pas la partie active ; supprimer l’archive courante démarre un nouveau bingo et révoque ses liens.
11. **Migrations** : rester additif pour les bases existantes et conserver un test de migration avec données réelles. L’ajout de `grid_size` se fait par `ALTER TABLE` ; l’élargissement du `CHECK` de `cells.position` (25 → 49) nécessite une reconstruction de table qui préserve identifiants et cochages. Les archives créées sans `grid_size` sont restituées avec la racine carrée de leur nombre de cases, uniquement si le résultat est un entier de 3 à 7 correspondant exactement à ce nombre ; sinon refuser avec `snapshot_invalid`.

## Sécurité et exploitation

- `ADMIN_PASSWORD` est obligatoire et doit faire au moins 12 caractères en production ; il ne se modifie pas dans l’UI. L’admin utilise `/admin/login` et une session aléatoire en mémoire de 12 heures, avec cookie `HttpOnly`, `SameSite=Strict` et `Secure` en production HTTPS. Une déconnexion, une expiration ou un redémarrage révoque la session. `BASE_URL` est l’origine publique HTTPS (HTTP uniquement sur le loopback pour les tests locaux).
- Les URL secrètes sont des identifiants bearer : HTTPS est obligatoire sur Internet et les journaux du reverse proxy peuvent les contenir.
- Ne pas désactiver Helmet, la validation d’origine ou les requêtes paramétrées. Conserver la limite de 32 Kio des corps JSON sur toutes les routes et des corps URL-encodés, avec une exception bornée à 64 Kio uniquement pour le formulaire URL-encodé `POST /admin/grid`.
- Conserver `Referrer-Policy: same-origin` : `no-referrer` provoque `Origin: null` sur les formulaires POST de Chrome, tandis que `same-origin` ne divulgue les URL secrètes à aucun site tiers.
- Ne pas lancer plusieurs réplicas sur le même fichier SQLite.
- Vérifier les tests, le parcours HTTP principal et le build Docker avant de considérer une évolution terminée.
