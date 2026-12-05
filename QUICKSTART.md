# Démarrage rapide pour un club

## Lancer Swish

1. Installez Docker Engine et Docker Compose sur un VPS ou un serveur du club.
2. Clonez le dépôt, puis configurez le nom de domaine dans Nginx Proxy Manager avec le conteneur `swish` et le port `8080`.
3. Sur le serveur, copiez `.env.example` vers `.env`, configurez les paramètres SMTP indiqués dans le README, puis démarrez l’application sur le domaine HTTPS avec `docker compose up -d --build`.
4. Dans **Administration → Créer un espace club**, saisissez le nom du club et l’adresse du responsable, puis demandez le code de validation envoyé par courriel. Le code expire après 15 minutes. Si la page se comporte différemment d’un appareil à l’autre après une mise à jour, rechargez-la complètement ou videz le cache du navigateur. Les données de concours sont ensuite synchronisées entre les appareils connectés à cet espace.
5. Depuis l’espace propriétaire, générez un code d’invitation pour chaque membre. Les invitations sont à usage unique et expirent après sept jours.
6. Personnalisez le nom, l’accroche, la couleur et le logo du club. Un logo de 512 Ko maximum est accepté.
7. Créez un concours, choisissez sa catégorie et son format. Dans **Administration → Concours & participants**, définissez un mot de passe organisateur (12 caractères minimum) et générez un lien propre à ce concours. Communiquez le lien et le mot de passe à la personne qui animera la session : elle pourra ajouter des participants, gérer le chrono et saisir les scores, sans accéder aux autres concours ni aux réglages du club. Générer à nouveau un lien révoque l’ancien accès. L’administration qui crée le lien doit être connectée à l’espace club en tant que propriétaire. Si un ordinateur ne peut pas se connecter, vérifiez que son adresse est exactement la même adresse HTTPS que celle utilisée sur le téléphone (même nom d’hôte, sans variante `www` ou accès par adresse IP). Utilisez **Affichage public** pour l’écran de projection.
8. Pour publier les résultats, générez un lien public depuis l’espace club. Ce lien donne accès aux résultats finalisés du concours actif pendant 30 jours.

## Démonstration

La page d’accueil propose **Présentation**, qui ouvre la démonstration interactive à `https://votre-domaine/app.html?demo=1`, et **Connexion**, qui ouvre directement l’écran de connexion. La démonstration contient uniquement des données fictives et ses modifications restent dans le navigateur de démonstration, sans être envoyées vers un compte club.

## Accès hors ligne

Après une première visite en ligne, l’application peut afficher sa coquille hors ligne sur les navigateurs prenant en charge les service workers. Les enregistrements effectués hors ligne restent en local ; reconnectez-vous puis utilisez **Réessayer la synchronisation** pour les envoyer. Les nouvelles sessions, invitations et liens publics nécessitent une connexion Internet.

## Confidentialité et conservation

Les noms des participants, les scores, le classement, les catégories et la durée sont conservés dans le volume Docker `swish-data` du serveur du club. Les mots de passe sont stockés sous forme de dérivés PBKDF2, et les sessions utilisent des cookies HttpOnly. Les liens publics donnent les noms des joueurs et leurs résultats finalisés ; révoquez un lien en générant un nouveau, et évitez d’y inclure des informations sensibles. Le club doit informer les participants et responsables légaux de l’usage de leurs noms et résultats et limiter les informations collectées. Configurez des sauvegardes chiffrées et régulières du volume `swish-data` ; l’application ne les transmet à aucun tiers.

Le mode démonstration n’est pas un espace cloisonné multi-locataire sur un domaine partagé. Déployez-le sur une instance de démonstration distincte avant de communiquer un lien public.
