# Swish

Swish est une plateforme web de gestion de concours de tirs à trois points. Elle représente un demi-terrain interactif avec cinq postes et 25 tirs par participant, un chronomètre réglable, le suivi des réussites et des échecs, plusieurs concours, l’enregistrement des scores et la désignation des gagnants. L’application statique se déploie avec Docker Compose et s’intègre à Nginx Proxy Manager pour l’accès HTTPS.

![Capture d’écran de Swish — interface de gestion du concours](screenshots/swish.png)

## Déploiement avec Docker Compose et Nginx Proxy Manager

Prérequis : Docker Engine, Docker Compose et Nginx Proxy Manager connecté à un réseau Docker externe partagé. Vérifiez le nom du réseau NPM avec `docker network ls` (souvent `npm_default` ou `nginx-proxy-manager_default`). Le réseau peut être précisé dans `.env` avec `NPM_NETWORK=nom_du_reseau`. Le réseau externe doit déjà exister avant le démarrage.

Les deux fichiers sont automatiquement fusionnés par Docker Compose. L’override publie `127.0.0.1:8080` pour faciliter les tests depuis l’hôte ; Nginx Proxy Manager accède au conteneur via le réseau Docker, indépendamment de ce port. Sur le VPS, vous pouvez lancer le Compose principal seul : `docker compose -f docker-compose.yml up --build -d`.

```sh
docker compose up --build -d
docker compose ps
```

Dans Nginx Proxy Manager, créez un Proxy Host avec le nom de domaine souhaité, puis définissez le Forward Hostname / IP sur `swish` et le Forward Port sur `8080`. Activez le certificat SSL et Force SSL. Le port `8080` est uniquement joignable depuis le réseau Docker NPM.

La création publique d’un espace club nécessite par défaut la validation du courriel par un code à 6 chiffres. Configurez les identifiants SMTP dans le fichier `.env` à partir de `.env.example` (`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`). Pour un service STARTTLS typique, gardez `SMTP_PORT=587` et `SMTP_SECURE=false`; pour une connexion TLS implicite, utilisez généralement le port 465 et `SMTP_SECURE=true`.

Vous pouvez désactiver la création publique des comptes avec `ALLOW_PUBLIC_REGISTRATION=false`. Cela masque aussi l’onglet d’inscription et bloque les routes publiques d’inscription/validation. Les administrateurs pourront toutefois ajouter des membres depuis la page Administration. Pour créer le premier compte administrateur ou promouvoir un compte existant, définissez `ADMIN_EMAIL` et `ADMIN_PASSWORD` (12 caractères minimum) dans `.env`; `ADMIN_CLUB_NAME` permet de définir le nom de son espace club. Les comptes créés par l’administrateur sont validés immédiatement et rattachés au même club. Choisissez un mot de passe fort et retirez les variables `ADMIN_EMAIL`/`ADMIN_PASSWORD` après le premier démarrage si vous ne voulez pas que le mot de passe soit réappliqué au redémarrage. Redémarrez ensuite avec `docker compose up -d --build`.

Pour tester directement depuis le VPS, le fichier override publie `127.0.0.1:8080` :

```sh
curl http://127.0.0.1:8080/
```

```sh
docker compose logs -f swish
docker compose down
```

## Déploiement sur un VPS

1. Installer Docker Engine et Docker Compose sur le VPS.
2. Cloner le dépôt et entrer dans son dossier :

   ```sh
   git clone <URL_DE_VOTRE_DEPOT_GITHUB> swish
   cd swish
   ```

3. Démarrer le service :

   ```sh
   docker compose -f docker-compose.yml up --build -d
   ```

4. Vérifier l’état du conteneur :

   ```sh
   docker compose -f docker-compose.yml ps
   docker inspect --format='{{.State.Health.Status}}' swish
   ```

L’application s’appuie sur Nginx embarqué dans l’image comme serveur de fichiers statiques ; Nginx Proxy Manager gère le nom de domaine et le HTTPS. HTTPS est nécessaire pour les fonctions cryptographiques Web Crypto utilisées par la page d’administration.

Pour mettre à jour après un push GitHub :

```sh
git pull
docker compose -f docker-compose.yml up --build -d
```

## GitHub Actions

Le workflow `.github/workflows/docker.yml` vérifie la syntaxe JavaScript, construit l’image Docker et effectue un test HTTP de santé à chaque pull request et push sur `main` ou un tag `v*`.

Pour publier le projet sur GitHub, créez un dépôt vide, puis ajoutez son adresse comme remote et poussez la branche `main` :

```sh
git init -b main
git add index.html Dockerfile docker-compose.yml docker-compose.override.yml .dockerignore .gitignore .env.example .github/workflows/docker.yml README.md screenshots/swish.png
git commit -m "Rename app to Swish"
git remote add origin <URL_DE_VOTRE_DEPOT_GITHUB>
git push -u origin main
```

## Stockage et administration

Les concours, participants et résultats sont sauvegardés localement dans le `localStorage` et, une fois connecté à un espace club, synchronisés avec les fichiers JSON du serveur dans le volume Docker `swish-data`. Depuis l’administration, utilisez **Exporter les données** pour télécharger une sauvegarde JSON et **Importer une sauvegarde** pour la restaurer. Hors espace club, le mot de passe d’administration est configuré dans le navigateur et protège uniquement l’interface de cet appareil ; il ne remplace pas l’authentification serveur. Pour créer ou rejoindre un espace club, utilisez les formulaires affichés dans **Administration** et accédez au site en HTTPS en production (le cookie de session est sécurisé).

L’interface comprend un affichage public plein écran, une annulation du dernier tir, la reprise/correction d’une manche depuis l’administration, un historique consolidé, le réordonnancement des participants, un formulaire de départage en cas d’égalité au premier rang et un export CSV des résultats. Pour l’installation dans un club, le partage entre appareils, l’identité visuelle, les invitations, le fonctionnement hors ligne, la démo et les données personnelles, consultez [Démarrage rapide pour un club](QUICKSTART.md) et [la notice de confidentialité](privacy.html). Le serveur utilise uniquement Node.js 22 et des fichiers JSON dans le volume persistant `swish-data`. Adaptez impérativement la notice de confidentialité à l’hébergement et aux contacts réels du club avant diffusion publique.

Les tests se lancent avec `npm test`.
