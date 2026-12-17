# Parking Auto

Application web (PWA) qui répond à deux besoins avec une seule règle de
vitesse GPS, utilisée différemment dans chaque sens :

1. **Vous partez** → dès que votre vitesse atteint le seuil (25 km/h par
   défaut), à condition d'être restée en dessous sans interruption pendant
   les N minutes précédentes (5 min par défaut), l'app vous demande
   **aussitôt** : « as-tu arrêté ton paiement ? ». Pas besoin de rouler
   longtemps après — un stop ou un feu juste après être reparti ne change
   rien, seul l'instant du démarrage compte.
2. **Vous vous garez** → une fois le seuil atteint au moins une fois, s'il
   n'est pas réatteint pendant N minutes (peu importe les variations en
   dessous entre-temps — trafic, manœuvre), l'app vous demande : « as-tu
   bien pensé à payer ton stationnement ? »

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
3. Sur l'écran **Accueil** : dès que l'arrivée est confirmée (voir règle
   ci-dessous), l'app **démarre le suivi toute seule** et vous demande si
   vous avez payé. Vous pouvez aussi démarrer manuellement avec "Je me gare
   ici".
4. Le suivi s'arrête **automatiquement**, immédiatement au moment où vous
   redémarrez (si l'arrêt précédent avait duré au moins N minutes).
5. **Embouteillage** : si le rappel « as-tu payé ? » apparaît alors que vous
   êtes juste bloqué dans le trafic, indiquez dans combien de minutes vous
   pensez arriver — l'app se tait jusque-là (moins le délai de confirmation),
   puis revérifie. Sans réponse, elle relance le rappel toutes les 30
   secondes (tant que l'app reste active) jusqu'à ce que vous répondiez ou
   repartiez.
6. **Historique** liste les stationnements passés avec durée, et la façon
   dont le suivi a démarré/s'est terminé (auto ou manuel).

## La règle de détection

Un seul seuil de vitesse — pas de Bluetooth, pas de capteur de mouvement, pas
de zones ni de distance. **Pourquoi pas le Bluetooth de l'autoradio ?** L'API
Web Bluetooth utilisable dans un navigateur ne couvre que le Bluetooth basse
consommation (BLE/GATT — capteurs, montres…) ; la connexion mains-libres/audio
d'une voiture utilise le Bluetooth classique (profils A2DP/HFP), invisible pour
n'importe quelle page web, sur iPhone comme sur Android. Ce n'est possible
qu'en app native — hors périmètre de cette PWA.

La règle (réglages **Seuil de vitesse** et **Minutes avant l'alerte** —
25 km/h et 5 min par défaut) :

- **Départ** — vitesse ≥ seuil **à l'instant précis** où elle le franchit,
  si elle était restée en continu sous le seuil pendant les N minutes
  précédentes → « as-tu arrêté ton paiement ? ». Si un suivi était actif, il
  se termine ; sinon l'alerte apparaît quand même (rappel indépendant de
  l'état interne — ex. l'app ne vous a pas vu arriver à cet endroit).
- **Arrivée** — une fois le seuil atteint au moins une fois, s'il n'est plus
  jamais réatteint pendant N minutes d'affilée → « as-tu bien pensé à payer
  ton stationnement ? ». Démarre le suivi si aucun n'était actif.
  - Si ignorée : le rappel se répète toutes les 30 secondes (tant que l'app
    reste active — mêmes limites de fond que le reste) jusqu'au départ ou à
    une réponse.
  - Répondre avec un nombre de minutes (ex. embouteillage, ETA 12 min) met
    l'alerte en dormance pendant (ETA − N minutes), puis la fait revérifier
    automatiquement.

Limites assumées : rouler en continu sous le seuil pendant plus de N minutes
(bouchon, rue lente) sans jamais le réatteindre déclenche le même rappel
qu'un vrai stationnement — c'est justement ce que couvre la réponse ETA.
Ajustez les seuils dans **Réglages** selon votre usage.

## Simulateur de scénario (`simulate.html`)

Pour tester sans se déplacer réellement : ouvrez **Simulateur de scénario**
depuis l'écran d'accueil (ou `simulate.html` directement). Vous construisez un
trajet — point de départ, puis des étapes "🚗 Rouler vers…" (destination +
vitesse) et "⏸️ Rester à l'arrêt…" (durée) — et le simulateur l'exécute sur une
horloge virtuelle à travers le **même moteur de décision que l'app réelle**
(`js/engine.js`, partagé entre les deux), pas une resimulation approximative :
mêmes réglages, mêmes seuils. Le résultat affiche un journal horodaté
(démarrages/arrêts automatiques et leur déclencheur, durée). Il n'écrit jamais
dans votre session ou historique réels. (Le cycle interactif ETA/dormance
n'est pas simulé pour l'instant — seul le scénario de base démarrage/arrêt
est couvert.)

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

## Notifications sur Android — pièges rencontrés en conditions réelles

Trois couches distinctes peuvent chacune bloquer silencieusement l'affichage
d'une notification, sans la moindre erreur JS visible — rencontrées et
corrigées une par une en testant sur un vrai téléphone :

1. **`new Notification(...)` est interdit sur Android Chrome** — il lève
   `TypeError: Illegal constructor`. Il faut passer par
   `ServiceWorkerRegistration.showNotification()` (c'est ce que fait
   `notify()` dans `js/app.js`, avec repli sur le constructeur classique pour
   les plateformes qui en ont besoin).
2. **Réglage Android par site** (Paramètres → Apps → Chrome →
   Notifications → *nom du site*) peut être désactivé indépendamment de la
   permission JS (`Notification.permission` peut afficher `"granted"` alors
   que ce réglage-ci coupe quand même l'affichage).
3. **Filtre anti-spam de Chrome** — un nouveau site sans historique
   d'interaction peut voir ses notifications regroupées sous un bandeau
   générique « Possible spam », cachant le contenu réel. Il faut taper
   « Show notifications » dans ce bandeau pour que Chrome fasse confiance au
   site.

Le bouton **« Tester la notification »** dans Réglages exécute le même code
pas à pas et affiche chaque étape à l'écran (permission, service worker,
erreur exacte le cas échéant) — le seul moyen pratique de diagnostiquer ça
sur un téléphone qu'on ne peut pas inspecter directement.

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
