# Parking Auto

Application web (PWA) qui répond à deux besoins :

1. **Arrêter automatiquement le suivi quand vous quittez votre place** — l'app
   surveille votre position GPS pendant que vous êtes stationné et termine le
   suivi dès que vous vous éloignez suffisamment de l'endroit où vous vous
   êtes garé.
2. **Vous alerter quand vous êtes dans une zone de stationnement payant** —
   l'app compare votre position aux zones payantes que vous avez enregistrées
   (manuellement ou importées depuis un open data) et vous propose de démarrer
   le suivi si l'horaire en cours est payant.

Il ne s'agit **pas** d'un vrai moyen de paiement : l'app mesure la durée, estime
le coût selon le tarif de la zone, et vous rappelle de régler via votre moyen
habituel (horodateur, appli du type PayByPhone, etc.). Toutes les données
restent en local sur l'appareil (`localStorage`), il n'y a ni compte ni serveur.

## Utilisation

1. Ouvrir `index.html` servi en HTTPS (obligatoire pour la géolocalisation —
   voir déploiement ci-dessous). En local pour tester : `python3 -m http.server`
   puis `http://localhost:8000` (la géoloc fonctionne aussi sur `localhost` en
   HTTP).
2. Autoriser la géolocalisation, puis les notifications si proposé.
3. Onglet **Zones** : ajouter vos zones payantes habituelles (le rayon est
   centré sur votre position actuelle au moment de l'ajout), ou importer un
   fichier GeoJSON d'open data municipal (ex. data.gouv.fr, portail open data
   de votre ville — cherchez "stationnement payant").
4. Sur l'écran **Accueil** : si vous entrez dans une zone payante pendant les
   horaires payants, une bannière propose de démarrer le suivi. Vous pouvez
   aussi démarrer manuellement avec "Je me gare ici". Et si l'app détecte que
   vous veniez de conduire puis que vous êtes à l'arrêt dans une zone payante
   connue, elle **démarre le suivi toute seule** (voir "Détection du
   déplacement" ci-dessous) — pas besoin d'appuyer sur un bouton.
5. Le suivi s'arrête **automatiquement** dès que vous vous éloignez de la
   place (distance configurable dans **Réglages**, 60 m par défaut, avec
   confirmation sur plusieurs lectures GPS pour éviter les faux positifs liés
   au bruit GPS), ou dès que l'app détecte que vous avez recommencé à rouler
   (déclencheur plus rapide, utile quand le GPS met du temps à confirmer la
   distance, par ex. en sortie de parking couvert).
6. **Historique** liste les stationnements passés avec durée, coût estimé, et
   la façon dont le suivi s'est terminé (auto ou manuel).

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
  Si ce point est dans une zone payante active, le suivi démarre tout seul.
- Une reprise de vitesse "conduite" pendant un suivi actif termine
  immédiatement la session (vous avez clairement redémarré).
- Entre les deux seuils (arrêt à un feu, trafic dense), l'état ne change pas :
  ça évite les faux déclenchements.

Limites assumées : un très long arrêt en circulation dense pourrait, en
théorie, être pris pour un stationnement si son immobilité dépasse le délai
réglé *et* tombe dans une zone payante — réduire le délai de confirmation
augmente ce risque, l'augmenter réduit la réactivité. Une bicyclette rapide
pourrait aussi être classée "conduite". Ajustez les seuils dans **Réglages**
selon votre usage.

## Simulateur de scénario (`simulate.html`)

Pour tester sans se déplacer réellement : ouvrez **Simulateur de scénario**
depuis l'écran d'accueil (ou `simulate.html` directement). Vous construisez un
trajet — point de départ, puis des étapes "🚗 Rouler vers…" (destination +
vitesse) et "⏸️ Rester à l'arrêt…" (durée) — et le simulateur l'exécute sur une
horloge virtuelle à travers le **même moteur de décision que l'app réelle**
(`js/engine.js`, partagé entre les deux), pas une resimulation approximative :
mêmes zones, mêmes réglages, mêmes seuils. Le résultat affiche un journal
horodaté (entrées/sorties de zone, démarrages/arrêts automatiques et leur
déclencheur, coût estimé). Il n'écrit jamais dans votre session ou historique
réels — seules vos zones et réglages existants sont lus.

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
  hors périmètre ici. L'app fait du suivi/estimation/rappel.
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
- **Couverture des zones payantes = ce que vous y mettez.** Il n'existe pas
  d'API unique et universelle couvrant toutes les villes ; l'app vous laisse
  donc importer les données ouvertes disponibles pour vos villes (format
  GeoJSON) et/ou ajouter vos zones habituelles à la main (le plus fiable au
  quotidien).

## Structure

```
index.html               UI principale (single page, onglets JS)
simulate.html             simulateur de scénario (voir ci-dessus)
css/style.css             styles (clair/sombre auto)
js/geo.js                 distance, geofencing, vitesse, calcul de coût
js/engine.js               moteur de décision (partagé app réelle + simulateur)
js/store.js                persistance locale (zones, historique, réglages)
js/app.js                  câblage UI de l'app réelle (géoloc, DOM, notifications)
js/simulate.js              câblage UI du simulateur (horloge virtuelle)
data/zones-sample.json    zones de démonstration (Paris, Lyon, Bruxelles-approx) — à adapter
manifest.webmanifest      métadonnées PWA (installation écran d'accueil)
sw.js                      service worker (cache hors-ligne de l'app shell)
```
