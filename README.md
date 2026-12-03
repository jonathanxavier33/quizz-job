# 🎟️ Quiz Show — l'anglais des métiers de bouche

Un jeu télévisé en classe : **un écran animateur** (projeté) et **un téléphone par candidat** (jusqu'à 14).
5 thèmes : boulangerie, pâtisserie, boucherie, tourier, charcuterie.

Déroulé d'une partie : 15 QCM en simultané → cartes Vol → 2 duels de buzz → cartes Vol → défi de prononciation → cartes Vol → sondage surprise → cartes Vol → grande finale.

## Jouer

1. L'animateur ouvre le site sur l'ordinateur relié au projecteur, clique **🎬 Animateur** et choisit un thème.
2. Les candidats **scannent le QR code** (ou ouvrent le site, cliquent **📱 Candidat** et tapent le code à 4 lettres).
3. L'animateur lance le spectacle et juge les réponses orales avec les boutons en bas de l'écran.

Il faut au moins 2 candidats. La case « bots » ajoute 3 joueurs automatiques, pour tester seul.

## Publier sur GitHub Pages (gratuit)

1. Créez un dépôt sur GitHub (par ex. `quiz-show`), public.
2. Envoyez **tout le contenu de ce dossier** à la racine du dépôt (bouton *Add file → Upload files*, glissez-déposez les fichiers **et** le dossier `vendor`).
3. Dans le dépôt : **Settings → Pages → Build and deployment → Source : Deploy from a branch**, branche `main`, dossier `/ (root)`, puis **Save**.
4. Après une minute, le jeu est en ligne sur `https://VOTRE-NOM.github.io/quiz-show/`.

## Comment les téléphones se connectent

Il n'y a pas de serveur de jeu : **l'onglet animateur est le serveur**. Les téléphones s'y connectent en WebRTC (bibliothèque [PeerJS](https://peerjs.com), incluse dans `vendor/`). Le serveur public gratuit de PeerJS sert uniquement à la mise en relation, puis les données passent directement entre les appareils.

- **Le plus fiable : tout le monde sur le même Wi-Fi.**
- Avec certains réseaux stricts (4G/5G, Wi-Fi d'établissement filtré), la connexion directe peut échouer. Il faut alors un serveur TURN : ajoutez-le dans `ICE_SERVERS` en haut de `app.js`.
- Sans Internet, le jeu marche encore **entre onglets d'un même navigateur** (mode local).
- Pour utiliser votre propre serveur PeerJS : `?peer=mon-serveur.com:443`.
- **Gardez l'onglet animateur ouvert et au premier plan.** S'il est rechargé, cliquez sur « Reprendre la salle » : les téléphones se reconnectent tout seuls.

## Modifier les questions

Tout le contenu est dans `data.js` (un objet par thème) :

- `qcm` : `question`, 4 `choices`, `answer` = position de la bonne réponse (0 à 3), `explain` (facultatif). L'ordre des choix est mélangé à chaque partie.
- `words` : mot, API, indice de prononciation.
- `rapids` : mot français → réponse anglaise attendue (`alts` = variantes acceptées).
- `polls` : question et 2 à 4 options.

Un thème incomplet (moins de 15 QCM, 12 mots ou 8 réponses rapides) est ignoré au chargement.

## Paramètres d'URL

| Paramètre | Effet |
|---|---|
| `?salle=ABCD` | ouvre directement l'écran « rejoindre » (c'est le lien du QR code) |
| `?offline` | désactive la connexion entre appareils |
| `?peer=hote:port` | serveur PeerJS personnalisé |
| `?fast` | bots accélérés (tests) |

## Licences

Code du jeu : libre d'usage. `vendor/peerjs.min.js` (PeerJS, MIT) et `vendor/qrcode.js` (Kazuhiko Arase, MIT).
