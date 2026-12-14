# Serveur des notifications push

Petit serveur Cloudflare Workers (offre gratuite) qui envoie les rappels de révision choisis dans Paramètres > Notifications de révision.

- `worker.js` : le serveur. Il garde les abonnements (un par téléphone, avec son rythme, son heure et son fuseau) dans un espace KV et envoie les notifications toutes les 15 minutes si c'est l'heure. Les clés VAPID sont générées par le serveur au premier appel et restent dans le KV : aucun secret dans ce dépôt.
- `wrangler.toml` : configuration pour un déploiement en ligne de commande.

## Déploiement depuis le tableau de bord Cloudflare

1. Workers & Pages > Créer > Worker, nom `revisions-notifs`, puis coller le contenu de `worker.js` dans l'éditeur et déployer.
2. Stockage > KV > créer un espace `revisions-notifs`.
3. Dans le Worker : Paramètres > Liaisons > ajouter l'espace KV avec le nom de variable `RV`.
4. Dans le Worker : Paramètres > Déclencheurs > ajouter le déclencheur cron `*/15 * * * *`.
5. Copier l'adresse du Worker (`https://revisions-notifs.<compte>.workers.dev`) dans `index.html`, constante `PUSH_API`.

Vérification : `https://revisions-notifs.<compte>.workers.dev/cle` doit renvoyer `{"cle":"..."}`.

## Ce que voit l'utilisateur

Sur iPhone (iOS 16.4 ou plus récent), les notifications ne marchent que dans l'app ajoutée à l'écran d'accueil depuis Safari. Sur Android et ordinateur, directement dans le navigateur. Chacun active les notifications une fois, sur son appareil.

## Analyse des cours par l'IA (onglet « Mes cours »)

Route `/ia` : le cours collé ou importé est analysé par une IA qui renvoie une fiche structurée, des chiffres clés, des flashcards et des questions de quiz. Limite : 40 analyses par jour pour toute l'app.

- Par défaut : Workers AI de Cloudflare (liaison `AI`), compris dans le compte gratuit, cours tronqué à 14 000 caractères.
- Plus précis : ajouter dans le Worker le secret `ANTHROPIC_API_KEY` (clé créée sur console.anthropic.com, facturée à l'usage). Le serveur utilise alors Claude, cours jusqu'à 60 000 caractères. Variable facultative `MODELE_CLAUDE` pour changer de modèle.
