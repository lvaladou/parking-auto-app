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
   aussi démarrer manuellement avec "Je me gare ici".
5. Le suivi s'arrête **automatiquement** dès que vous vous éloignez de la
   place (distance configurable dans **Réglages**, 60 m par défaut, avec
   confirmation sur plusieurs lectures GPS pour éviter les faux positifs liés
   au bruit GPS).
6. **Historique** liste les stationnements passés avec durée et coût estimé.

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
index.html            UI principale (single page, onglets JS)
css/style.css          styles (clair/sombre auto)
js/geo.js               distance, geofencing, calcul de coût
js/store.js             persistance locale (zones, historique, réglages)
js/app.js               logique applicative + câblage UI
data/zones-sample.json  zones de démonstration (Paris, Lyon) — à supprimer/adapter
manifest.webmanifest    métadonnées PWA (installation écran d'accueil)
sw.js                    service worker (cache hors-ligne de l'app shell)
```
