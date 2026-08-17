# Parking Auto

Application web (PWA) qui répond à deux besoins :

1. **Arrêter automatiquement le suivi quand vous quittez votre place** — l'app
   surveille votre position GPS pendant que vous êtes stationné et termine le
   suivi dès que vous vous éloignez suffisamment de l'endroit où vous vous
   êtes garé, ou dès qu'elle détecte que vous avez recommencé à rouler.
2. **Démarrer le suivi dès que vous vous garez** — l'app détecte, à partir de
   votre vitesse GPS, la transition "vous conduisiez → vous êtes à l'arrêt",
   et démarre le suivi toute seule, sans bouton à presser.

**Version 1 — modèle volontairement simple :** pas de zones géolocalisées, pas
de tarifs. L'app suppose que **tout endroit où vous vous arrêtez après avoir
conduit est payant**, et se contente de mesurer la durée du stationnement.
Elle ne réalise aucun paiement réel non plus : c'est un suivi + rappel, pas un
moyen de paiement. Toutes les données restent en local sur l'appareil
(`localStorage`), il n'y a ni compte ni serveur.

## Utilisation

1. Ouvrir `index.html` servi en HTTPS (obligatoire pour la géolocalisation —
   voir déploiement ci-dessous). En local pour tester : `python3 -m http.server`
   puis `http://localhost:8000` (la géoloc fonctionne aussi sur `localhost` en
   HTTP).
2. Autoriser la géolocalisation, puis les notifications si proposé.
3. Sur l'écran **Accueil** : dès que l'app détecte que vous veniez de
   conduire puis que vous êtes à l'arrêt depuis quelques minutes, elle
   **démarre le suivi toute seule**. Vous pouvez aussi démarrer manuellement
   avec "Je me gare ici".
4. Le suivi s'arrête **automatiquement** dès que vous vous éloignez de la
   place (distance configurable dans **Réglages**, 60 m par défaut, avec
   confirmation sur plusieurs lectures GPS pour éviter les faux positifs liés
   au bruit GPS), ou dès que l'app détecte que vous avez recommencé à rouler
   (déclencheur plus rapide, utile quand le GPS met du temps à confirmer la
   distance, par ex. en sortie de parking couvert).
5. **Historique** liste les stationnements passés avec durée, et la façon
   dont le suivi a démarré/s'est terminé (auto ou manuel).

## Détection du déplacement (conduite → stationné)

Pas de Bluetooth ni de capteur de mouvement : uniquement les positions GPS
successives. **Pourquoi pas le Bluetooth de l'autoradio ?** L'API Web
Bluetooth utilisable dans un navigateur ne couvre que le Bluetooth basse
consommation (BLE/GATT — capteurs, montres…) ; la connexion mains-libres/audio
d'une voiture utilise le Bluetooth classique (profils A2DP/HFP), qui est
invisible pour n'importe quelle page web, sur iPhone comme sur Android. Ce
n'est possible qu'en app native (API Bluetooth classique côté Android,
changement de route audio `AVAudioSession` côté iOS) — hors périmètre de
cette PWA.

À la place, l'app déduit le déplacement de la vitesse entre deux positions
GPS successives (`coords.speed` quand le téléphone le fournit, sinon calculée
à partir de la distance/temps entre deux relevés) :

- Vitesse soutenue au-dessus du seuil "conduite" (20 km/h par défaut, réglable)
  pendant au moins ~25 secondes → l'app considère que vous conduisez.
- Vitesse retombée sous ~4 km/h et **restée** ainsi pendant le nombre de
  minutes réglé ("Minutes à l'arrêt avant de considérer stationné", 2 min par
  défaut) après une phase de conduite confirmée → probable stationnement.
  Le suivi démarre tout seul (tout arrêt = payant, en v1).
- Une reprise de vitesse "conduite" pendant un suivi actif termine
  immédiatement la session (vous avez clairement redémarré).
- Entre les deux seuils (arrêt à un feu, trafic dense), l'état ne change pas :
  ça évite les faux déclenchements.

Limites assumées : un très long arrêt en circulation dense pourrait, en
théorie, être pris pour un stationnement si son immobilité dépasse le délai
réglé — réduire le délai de confirmation augmente ce risque, l'augmenter
réduit la réactivité. Une bicyclette rapide pourrait aussi être classée
"conduite". Ajustez les seuils dans **Réglages** selon votre usage.

## Simulateur de scénario (`simulate.html`)

Pour tester sans se déplacer réellement : ouvrez **Simulateur de scénario**
depuis l'écran d'accueil (ou `simulate.html` directement). Vous construisez un
trajet — point de départ, puis des étapes "🚗 Rouler vers…" (destination +
vitesse) et "⏸️ Rester à l'arrêt…" (durée) — et le simulateur l'exécute sur une
horloge virtuelle à travers le **même moteur de décision que l'app réelle**
(`js/engine.js`, partagé entre les deux), pas une resimulation approximative :
mêmes réglages, mêmes seuils. Le résultat affiche un journal horodaté
(démarrages/arrêts automatiques et leur déclencheur, durée). Il n'écrit jamais
dans votre session ou historique réels.

Les points de départ/destination prédéfinis se limitent pour l'instant à deux
adresses de test à Bruxelles (avenue Brugmann, Forest ; rue Général
Capiaumont, Etterbeek) — coordonnées trouvées par recherche web, précises au
niveau de la rue mais pas garanties au numéro exact (pas de géocodeur direct
accessible depuis l'environnement de développement).

## Déploiement (GitHub Pages)

Le dossier racine est un site statique autonome (pas de build). Pour
l'installer sur téléphone :

1. Activer GitHub Pages sur la branche voulue (Settings → Pages → Deploy from
   branch → `/ (root)`).
2. Ouvrir l'URL générée sur le téléphone, puis "Ajouter à l'écran d'accueil"
   (Safari/Chrome) pour l'installer comme une vraie app.

## Limites techniques (honnêtes) à connaître

- **Pas de vrai paiement.** Intégrer un vrai paiement bancaire (Stripe ou
  équivalent) demande un compte marchand, de la conformité et un backend —
  hors périmètre ici. L'app fait du suivi/rappel de durée.
- **Pas de zones ni de tarifs (v1).** L'app suppose que tout arrêt après une
  conduite est payant, sans distinguer les vrais emplacements gratuits des
  payants, ni calculer de coût. À réintroduire plus tard avec de vraies
  données vérifiées (zones, horaires, tarifs) si besoin.
- **Géolocalisation en arrière-plan limitée, surtout sur iPhone.** Les
  navigateurs arrêtent le GPS quand l'onglet est en arrière-plan ou l'écran
  verrouillé (contrainte plateforme, pas un bug de l'app). En pratique :
  gardez l'app ouverte pendant le trajet pour une détection fiable en temps
  réel ; sinon, à la réouverture de l'app, elle revérifie immédiatement votre
  position et termine la session si vous avez déjà quitté les lieux entre
  temps. Sur Android, une app installée peut tenir un peu mieux en tâche de
  fond que sur iOS, mais aucune des deux ne garantit un suivi 100% fiable
  écran éteint — une vraie app native (Swift/Kotlin) avec géofencing système
  serait nécessaire pour lever cette limite complètement.

## Structure

```
index.html               UI principale (single page, onglets JS)
simulate.html             simulateur de scénario (voir ci-dessus)
css/style.css             styles (clair/sombre auto)
js/geo.js                 distance et vitesse entre positions GPS
js/engine.js               moteur de décision (partagé app réelle + simulateur)
js/store.js                persistance locale (historique, réglages)
js/app.js                  câblage UI de l'app réelle (géoloc, DOM, notifications)
js/simulate.js              câblage UI du simulateur (horloge virtuelle)
manifest.webmanifest      métadonnées PWA (installation écran d'accueil)
sw.js                      service worker (cache hors-ligne de l'app shell)
```
