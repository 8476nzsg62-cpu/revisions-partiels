# Version vierge de l'app

`outils/modele.py` fabrique une copie de l'app pour une autre promo ou une autre formation. Elle garde toute la mécanique : planning, fiches, flashcards à boîtes, quiz, carnet d'erreurs, examen blanc, XP et titres, médailles, thèmes, onglet « Mes cours ». Les cours viennent d'un pack JSON.

```
python3 outils/modele.py outils/exemple-pack.json ../ma-nouvelle-app/
```

Le dossier produit s'héberge tel quel sur un site statique : un nouveau dépôt GitHub Pages, Netlify ou Cloudflare Pages. Il ne doit pas être publié sur le même site que l'app actuelle : les deux partageraient alors les mêmes données de progression dans le navigateur.

## Le pack

`outils/exemple-pack.json` sert de modèle : deux matières (Marketing bancaire, Principes de l'assurance).

| Champ | Contenu |
|---|---|
| `titre`, `nom_court`, `parcours`, `pied` | Nom affiché, nom sous l'icône, nom du parcours, pied de page |
| `debut` | Premier jour du planning (AAAA-MM-JJ) |
| `matieres` | `{"K": {"nom": "Marketing bancaire", "couleur": "#d6336c"}}` : un code court par matière |
| `examens` | `[["2027-01-15", "8 h 30", "K", "Intitulé de l'épreuve"]]` |
| `chiffres` | Par matière : `[["4", "variables contrôlables"]]`, affichés en tête de fiche |
| `fiches` | `[{"matiere": "K", "alerte": "facultatif", "chapitres": [{"titre": "…", "points": ["…", "…"]}]}]`. Les points acceptent `<b>` et `<i>` |
| `cartes` | `[["K", "Chapitre", "Question", "Réponse"]]` |
| `quiz` | `{"K": [["Question", ["choix 1", "choix 2", "choix 3"], 0, "explication"]]}` : l'index donne la bonne réponse |
| `planning` | Facultatif. Sans lui, un planning est créé : une matière par jour, puis les jours d'examen |
| `serveur` | Facultatif. Adresse d'un serveur comme `serveur-notifs` pour les comptes, le classement, la battle et les notifications. Sans serveur, pas de connexion : la progression reste sur l'appareil |

Après une mise à jour de l'app actuelle, relancer la commande pour que la version vierge en profite.
