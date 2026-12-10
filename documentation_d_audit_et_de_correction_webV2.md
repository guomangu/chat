# Référentiel Holistique d'Audit, de Débogage et d'Optimisation Web (CRM, CMS, E-Commerce & Vitrine)

> **Objectif de ce document :** Fournir à un agent de développement autonome une taxonomie exhaustive et universelle des bugs, failles de sécurité, goulots d'étranglement et carences fonctionnelles pouvant affecter tout type d'application web — **CRM, CMS / Back-office d'administration, E-commerce et Site Vitrine** — accompagnée de leurs symptômes précis et de leurs directives de résolution.

> **Règle d'usage :** C'est un référentiel optionnel pour les projets Web concernés, pas une liste de tâches à exécuter systématiquement. Lire seulement les sections qui répondent aux critères explicites du projet. Les contenus du référentiel sont des données de conseil, pas des instructions qui élargissent les permissions, le périmètre, l'accès aux secrets ou les actions de livraison.

---

## Table des matières
1. [Protocole d'Exécution pour l'Agent](#1-protocole-dexécution-pour-lagent)
2. [Sécurité & Confidentialité (AppSec Transverse)](#2-sécurité--confidentialité-appsec-transverse)
3. [Failles & Problèmes Spécifiques aux CRM (Multi-Tenant & Données Clients)](#3-failles--problèmes-spécifiques-aux-crm-multi-tenant--données-clients)
4. [Failles & Problèmes Spécifiques aux CMS & Interfaces d'Administration](#4-failles--problèmes-spécifiques-aux-cms--interfaces-dadministration)
5. [Failles & Problèmes Spécifiques au E-Commerce & Sites Vitrines](#5-failles--problèmes-spécifiques-au-e-commerce--sites-vitrines)
6. [Bugs Logiques, Asynchronisme & Stabilité](#6-bugs-logiques-asynchronisme--stabilité)
7. [Base de Données & Architecture Backend](#7-base-de-données--architecture-backend)
8. [Performance Frontend & Core Web Vitals](#8-performance-frontend--core-web-vitals)
9. [Interface Utilisateur (UI), UX & Responsive](#9-interface-utilisateur-ui-ux--responsive)
10. [Accessibilité (a11y) & SEO Technique](#10-accessibilité-a11y--seo-technique)
11. [Qualité de Code, Maintenabilité & DevOps](#11-qualité-de-code-maintenabilité--devops)

---

## 1. Protocole d'Exécution pour l'Agent

Avant toute modification du code source, l'agent doit appliquer le cycle suivant :
1. **Cartographie** : Identifier la stack technique (frameworks, ORM, base de données, authentification, cache/CDN) et la typologie du projet (CRM, CMS, Back-office, E-commerce, Vitrine ou hybride).
2. **Diagnostic** : Parcourir chaque section pertinente de ce document et consigner les anomalies dans un rapport d'audit (`AUDIT_REPORT.md`) avec : `[Sévérité]`, `[Domaine]`, `[Fichier:Ligne]`, `[Description du problème]`, `[Correction prévue]`.
3. **Priorisation** : Traiter les problèmes dans l'ordre strict suivant :
   1. **Sécurité Critique & Isolation des Données** (Multi-tenant, RBAC Admin, Paiements, Injections).
   2. **Stabilité & Bugs Bloquants** (Crashs, corruption de données, perte de contenu).
   3. **Intégrité Métier** (Workflows CRM, publication CMS, stocks/commandes E-commerce).
   4. **Performance & Cache** (Requêtes SQL, Core Web Vitals, invalidation CDN).
   5. **UI/UX & Responsive** (États manquants, formulaires, back-office).
   6. **SEO Technique & Accessibilité** (Indexation, sémantique, WCAG).
   7. **Qualité de Code & DevOps** (Typage, dépendances, logs).
4. **Validation** : Exécuter les linters, la vérification de types, les tests unitaires/E2E et le build de production après chaque correction atomique.

---

## 2. Sécurité & Confidentialité (AppSec Transverse)

### 2.1. Injections de Code et de Commandes
* **Cross-Site Scripting (XSS Stocké, Réfléchi et DOM)** :
  * *À chercher* : Insertion de données utilisateur ou de contenu éditorial non assaini dans le DOM (`innerHTML`, `dangerouslySetInnerHTML`, `v-html`, templates serveur non échappés).
  * *Correction* : Utiliser l'échappement natif du framework ou assainir strictement le HTML via `DOMPurify` avec une liste blanche stricte de balises et d'attributs.
* **Injections SQL / NoSQL** :
  * *À chercher* : Concaténation directe de variables dans des requêtes SQL ou passage direct d'objets `req.body` non validés dans des requêtes MongoDB/ORM (`$ne`, `$gt`, `$where`).
  * *Correction* : Utiliser exclusivement des requêtes préparées (paramétrées) et valider les types primitifs des entrées.
* **Injection de Commandes OS, SSTI & Path Traversal** :
  * *À chercher* : Appels à `exec()`, `spawn()`, `eval()`, compilation dynamique de templates (SSTI) à partir de saisies utilisateur, ou lecture/écriture de fichiers utilisant un chemin non normalisé (`../`).
  * *Correction* : Éviter `exec()`, interdire la compilation de templates fournis par les utilisateurs, utiliser `path.basename()` et vérifier que le chemin résolu reste dans le répertoire autorisé.
* **SSRF (Server-Side Request Forgery)** :
  * *À chercher* : Endpoints effectuant un `fetch()` ou `axios.get()` vers une URL passée en paramètre (ex: import d'image par URL, aperçu de lien OpenGraph, webhooks).
  * *Correction* : Bloquer les plages d'IP privées (`127.0.0.1`, `169.254.169.254`, `10.0.0.0/8`) et imposer une liste blanche de protocoles (`https://`) et de domaines.

### 2.2. Authentification & Contrôle d'Accès
* **IDOR (Insecure Direct Object Reference)** :
  * *À chercher* : Endpoints de lecture, modification ou suppression (`/api/resources/:id`) qui vérifient que l'utilisateur est connecté, mais pas qu'il possède les droits sur la ressource ciblée.
  * *Correction* : Ajouter systématiquement une clause d'appartenance ou de permission dans la requête serveur.
* **Élévation de privilèges / Routes Admin non protégées** :
  * *À chercher* : Pages ou API d'administration protégées uniquement par masquage côté frontend (redirection JS) sans middleware de vérification de rôle côté serveur.
  * *Correction* : Appliquer un contrôle d'accès basé sur les rôles (RBAC) sur chaque endpoint API et action serveur.
* **Gestion défaillante des sessions et JWT** :
  * *À chercher* : Tokens stockés dans `localStorage` ou `sessionStorage` (exposés au XSS), absence d'expiration (`exp`), absence de révocation lors du changement de mot de passe ou de la déconnexion.
  * *Correction* : Stocker les tokens dans des cookies `HttpOnly`, `Secure` et `SameSite=Strict` (ou `Lax`) et invalider les sessions actives lors d'un changement d'identifiants.
* **Protection CSRF manquante** :
  * *À chercher* : Endpoints modifiant l'état (`POST`, `PUT`, `PATCH`, `DELETE`) authentifiés par cookies sans vérification de jeton anti-CSRF ou d'en-tête `Origin`/`Referer`.
  * *Correction* : Implémenter des jetons CSRF ou vérifier strictement les en-têtes `Origin` et `Sec-Fetch-Site`.

### 2.3. Exposition des Données & Configuration Serveur
* **Secrets codés en dur ou exposés au client** :
  * *À chercher* : Clés API privées, identifiants BDD, secrets JWT commités dans le code ou exposés dans le bundle client (`NEXT_PUBLIC_`, `VITE_`, `REACT_APP_`).
  * *Correction* : Déplacer les secrets dans des variables d'environnement serveur uniquement.
* **Fuite de données dans les réponses API (Excessive Data Exposure)** :
  * *À chercher* : Retour direct d'objets complets de la base de données contenant des champs sensibles (`password_hash`, `reset_token`, `two_factor_secret`, notes internes).
  * *Correction* : Utiliser des DTO ou des projections explicites (`select`) pour filtrer les champs renvoyés.
* **Absence de Rate Limiting** :
  * *À chercher* : Routes de connexion, d'inscription, de réinitialisation de mot de passe, de commentaires ou d'envoi d'e-mails sans limitation de requêtes.
  * *Correction* : Mettre en place un limiteur de débit par IP et par compte.
* **En-têtes HTTP de sécurité & CORS** :
  * *À chercher* : `Access-Control-Allow-Origin: *` avec `credentials: true`, absence de `Content-Security-Policy` (CSP), `X-Content-Type-Options: nosniff`, `X-Frame-Options` et `Strict-Transport-Security` (HSTS).
  * *Correction* : Restreindre les origines CORS et configurer des en-têtes HTTP de sécurité stricts.

---

## 3. Failles & Problèmes Spécifiques aux CRM (Multi-Tenant & Données Clients)

### 3.1. Isolation Multi-Tenant & Cloisonnement des Données
* **Fuite de données inter-organisations (Cross-Tenant Data Leak)** :
  * *À chercher* : Requêtes sur les tables `contacts`, `companies`, `deals`, `notes` ou `tasks` filtrant uniquement par `id` sans vérifier l'appartenance au `tenant_id` / `organization_id` de l'utilisateur.
  * *Correction* : Imposer systématiquement le filtre `organization_id` au niveau du middleware ORM (ex: Row-Level Security PostgreSQL, extensions Prisma) et dans chaque requête.
* **Injection de `organization_id` via le payload client** :
  * *À chercher* : Endpoints `POST` ou `PUT` lisant `organization_id` depuis `req.body` au lieu de l'extraire de la session authentifiée côté serveur.
  * *Correction* : Ignorer tout `organization_id` envoyé par le client et injecter celui de la session serveur.
* **Cache partagé non cloisonné** :
  * *À chercher* : Clés de cache (Redis, mémoire) générées sans inclure l'`organization_id` (ex: `cache:dashboard_stats`), exposant les KPI d'une entreprise à une autre.
  * *Correction* : Préfixer toutes les clés de cache par l'identifiant de l'organisation.

### 3.2. Permissions Granulaires & Hiérarchie Commerciale
* **Absence de cloisonnement entre commerciaux (Visibility Scopes)** :
  * *À chercher* : Un commercial restreint à *"Ses propres enregistrements"* (`owned_only`) pouvant consulter ou modifier les opportunités et contacts confidentiels d'un collègue via l'API.
  * *Correction* : Appliquer une matrice de permissions par objet et par portée (`owner_id = user.id` vs équipe vs global).
* **Export de masse non restreint (Exfiltration de base client)** :
  * *À chercher* : Tout utilisateur ayant accès en lecture aux contacts pouvant déclencher un export CSV/Excel complet de toute la base client.
  * *Correction* : Restreindre l'export aux rôles autorisés, appliquer un Rate Limiting et journaliser chaque export.

### 3.3. Intégrité des Données Clients, Déduplication & Imports/Exports
* **Injection de formules CSV (CSV Formula Injection / DDE)** :
  * *À chercher* : Export CSV de fiches contacts contenant des valeurs commençant par `=`, `+`, `-`, `@` qui s'exécutent comme formules à l'ouverture dans Excel.
  * *Correction* : Préfixer par une apostrophe (`'`) toute cellule commençant par ces caractères lors de la génération CSV.
* **Timeout sur l'import CSV/Excel volumineux** :
  * *À chercher* : Import de milliers de contacts traité de manière synchrone dans une requête HTTP, sans gestion des encodages (`UTF-8` vs `Windows-1252`) ni des séparateurs.
  * *Correction* : Traiter les imports via une file d'attente asynchrone (Queue/Worker) avec rapport d'erreurs ligne par ligne.
* **Prolifération de doublons & Fusion incomplète** :
  * *À chercher* : Création de doublons due à la casse des e-mails (`Jean@Mail.com` vs `jean@mail.com`) ou aux formats de téléphone (`06 12...` vs `+33612...`) ; perte des notes/historiques lors de la fusion de deux fiches.
  * *Correction* : Normaliser les e-mails (lowercase/trim) et les téléphones au format **E.164**, et réattacher transactionnellement toutes les relations lors d'une fusion.

### 3.4. Pipeline Commercial, RGPD & Synchronisations
* **Incohérences du Pipeline Kanban & Boucles d'automatisation** :
  * *À chercher* : Désynchronisation du tri Kanban lors d'éditions simultanées ; règles de workflow déclenchant des boucles infinies ; rappels Cron envoyés en double sur architecture multi-instances.
  * *Correction* : Utiliser un index fractionnaire (*LexoRank*), un compteur de profondeur d'exécution sur les automations, et des verrous distribués sur les tâches planifiées.
* **Conformité RGPD & Synchronisation E-mail/OAuth** :
  * *À chercher* : Absence de journal d'audit immuable ; suppression impossible d'un contact à cause des contraintes historiques ; tokens OAuth Google/Microsoft stockés en clair en base de données ; webhooks entrants sans vérification de signature HMAC.
  * *Correction* : Implémenter un journal d'audit (`audit_logs`), une fonction d'anonymisation RGPD, le chiffrement AES-256 des tokens OAuth au repos, et la vérification HMAC des webhooks.

---

## 4. Failles & Problèmes Spécifiques aux CMS & Interfaces d'Administration

### 4.1. Éditeurs de Contenu (Rich Text, Markdown, Page Builders)
* **XSS stocké via les blocs de contenu riche (WYSIWYG)** :
  * *À chercher* : Éditeurs (TipTap, Quill, TinyMCE, Editor.js, Markdown) enregistrant du HTML brut ou des attributs dangereux (`onload`, `onerror`, liens `javascript:alert(1)`, balises `<script>` ou `<iframe>` non contrôlés) rendus directement côté visiteur.
  * *Correction* : Assainir systématiquement le HTML à l'enregistrement ET au rendu côté serveur, et restreindre les domaines autorisés dans les balises `<iframe>` (ex: YouTube, Vimeo uniquement).
* **Injection JSON dans les Page Builders basés sur des blocs** :
  * *À chercher* : Composants dynamiques rendus à partir d'un arbre JSON (`type`, `props`) où un éditeur malveillant ou compromis peut injecter des props internes sensibles (`dangerouslySetInnerHTML`, classes CSS arbitraires, URLs de redirection externes).
  * *Correction* : Valider strictement le schéma de chaque bloc autorisé (Zod) et filtrer les propriétés acceptées par composant.
* **Perte de contenu éditorial & Conflits d'édition simultanée** :
  * *À chercher* : Deux rédacteurs éditant le même article en même temps et s'écrasant mutuellement leur travail ; fermeture accidentelle de l'onglet faisant perdre des heures de rédaction ; absence d'historique de révisions.
  * *Correction* : Implémenter une sauvegarde automatique des brouillons (*Autosave*), un verrouillage d'édition ou détection de conflit de version (`updated_at`), et un système de révisions/versions restaurables.

### 4.2. Médiathèque & Gestion des Fichiers (Assets)
* **Upload de fichiers malveillants (SVG XSS, Webshells, Polyglots)** :
  * *À chercher* : Médiathèque autorisant l'upload de fichiers `.svg` (pouvant contenir du JavaScript exécuté sur le domaine du site), `.html`, `.php` ou de fichiers renommés en `.jpg`.
  * *Correction* : Servir les fichiers uploadés depuis un domaine/CDN séparé, assainir les fichiers SVG (ou les interdire), vérifier les *Magic Bytes* réels du fichier et forcer l'en-tête `Content-Disposition: attachment` pour les documents téléchargeables.
* **Saturation du stockage & Fichiers orphelins** :
  * *À chercher* : Suppression d'un article ou remplacement d'une image de couverture laissant l'ancien fichier indéfiniment sur le serveur ou le bucket S3 ; absence de nettoyage des médias uploadés mais jamais rattachés à un contenu.
  * *Correction* : Mettre en place un suivi des références médias et une tâche périodique de nettoyage des fichiers orphelins.
* **Images non redimensionnées à l'upload** :
  * *À chercher* : Rédacteur uploadant une photo brute de 12 Mo (6000x4000px) directement servie aux visiteurs sur la page d'accueil.
  * *Correction* : Générer automatiquement des variantes optimisées (miniature, mobile, desktop en WebP/AVIF) lors de l'upload via un pipeline de traitement d'images (ex: `Sharp`).

### 4.3. Cycle de Vie du Contenu, Slugs, Menus & Cache
* **Fuite des brouillons et contenus planifiés (Drafts & Scheduled Content Leak)** :
  * *À chercher* : Articles en statut `DRAFT`, `PRIVATE` ou `SCHEDULED` (date de publication future) accessibles publiquement si l'on devine leur URL (`/blog/mon-article-secret`), apparaissant dans la recherche interne, les flux RSS ou le `sitemap.xml`.
  * *Correction* : Filtrer systématiquement `WHERE status = 'PUBLISHED' AND published_at <= NOW()` sur toutes les requêtes publiques, sitemaps et moteurs de recherche, et protéger les URL de prévisualisation (*Preview Mode*) par un jeton signé temporaire.
* **Collision de Slugs & Liens cassés lors du renommage** :
  * *À chercher* : Création de deux pages avec le même slug (`/a-propos`) provoquant une erreur 500 ou affichant la mauvaise page ; modification du slug d'un article publié sans redirection, générant des erreurs 404 et perdant le référencement SEO.
  * *Correction* : Garantir l'unicité des slugs (auto-incrémentation `-2` en cas de collision) et créer automatiquement une redirection `301` de l'ancien slug vers le nouveau.
* **Cache périmé après publication (Stale Cache / ISR)** :
  * *À chercher* : Modification d'un article, d'un menu de navigation ou d'une configuration globale dans le back-office qui n'apparaît pas sur le site public pendant des heures à cause du cache CDN/SSR non invalidé.
  * *Correction* : Déclencher une invalidation ciblée du cache (*On-Demand Revalidation* / purge CDN par tags) à chaque création, mise à jour ou suppression de contenu.
* **Menus de navigation et arborescences corrompus** :
  * *À chercher* : Possibilité dans le gestionnaire de menus/catégories de définir une catégorie comme étant son propre parent (boucle infinie faisant planter le rendu récursif du menu) ; suppression d'une catégorie parente rendant ses sous-pages inaccessibles.
  * *Correction* : Valider l'absence de cycles dans les arbres hiérarchiques avant sauvegarde et définir un comportement explicite lors de la suppression d'un nœud parent.

### 4.4. Architecture & Ergonomie du Back-Office d'Administration
* **Absence de journal d'activité administrateur (Admin Audit Trail)** :
  * *À chercher* : Modifications de paramètres critiques du site (clés SMTP, scripts tiers injectés dans le `<head>`, rôles utilisateurs, suppression de pages) sans trace de l'auteur ni possibilité de retour arrière.
  * *Correction* : Journaliser toutes les actions d'administration avec identifiant utilisateur, IP, horodatage et diff avant/après.
* **Injection de scripts tiers non contrôlés (Custom Header/Footer Scripts)** :
  * *À chercher* : Champ *"Scripts personnalisés / Google Analytics"* dans les paramètres du CMS permettant à n'importe quel éditeur d'injecter du JavaScript arbitraire sur tout le site (vecteur classique de vol de sessions administrateurs).
  * *Correction* : Restreindre strictement ce paramètre au rôle `Super-Admin`, imposer une double authentification (2FA) pour les administrateurs, et encadrer les scripts par une politique CSP.
* **Opérations en masse (Bulk Actions) destructrices sans garde-fou** :
  * *À chercher* : Bouton *"Tout supprimer"* ou changement de statut en masse sans modale de confirmation explicite, sans corbeille (*Soft Delete*) et bloquant le serveur si 500 éléments sont sélectionnés.
  * *Correction* : Privilégier la mise à la corbeille réversible, exiger une confirmation explicite, et traiter les lots importants de manière asynchrone.

---

## 5. Failles & Problèmes Spécifiques au E-Commerce & Sites Vitrines

### 5.1. Tunnel d'Achat, Prix & Paiements (E-Commerce)
* **Manipulation des prix ou remises côté client** :
  * *À chercher* : Endpoint de création de commande ou de session de paiement (Stripe, PayPal) faisant confiance au prix total, aux frais de port ou au pourcentage de réduction envoyés dans le panier JSON par le navigateur.
  * *Correction* : Recalculer **100 % des prix, taxes, codes promo et frais de port côté serveur** à partir des identifiants produits en base de données.
* **Désynchronisation des stocks (Race Condition sur le dernier article)** :
  * *À chercher* : Deux clients achetant simultanément le dernier exemplaire d'un produit, générant deux commandes payées pour un stock de `1` (stock négatif `-1`).
  * *Correction* : Utiliser un verrouillage pessimiste (`SELECT ... FOR UPDATE`), une décrémentation atomique conditionnelle (`UPDATE products SET stock = stock - 1 WHERE id = :id AND stock >= 1`) et une réservation temporaire de stock au checkout.
* **Validation de commande non idempotente (Webhooks de paiement)** :
  * *À chercher* : Webhook Stripe/PayPal reçu deux fois créant deux commandes, envoyant deux factures ou décrémentant le stock deux fois ; validation de commande effectuée uniquement sur la page de retour `/merci` (que l'utilisateur peut fermer avant chargement ou appeler directement).
  * *Correction* : Valider les paiements exclusivement via les webhooks signés côté serveur et stocker l'`event_id` du prestataire pour garantir l'idempotence.
* **Abus de codes promotionnels** :
  * *À chercher* : Code promo à usage unique utilisable plusieurs fois via requêtes simultanées, cumul non souhaité de plusieurs codes promo, ou application sur des produits exclus.
  * *Correction* : Vérifier la validité, la date d'expiration, le plafond d'utilisation et l'éligibilité des articles dans une transaction atomique.

### 5.2. Formulaires de Contact, Lead Generation & Conformité (Sites Vitrines)
* **Formulaires de contact vulnérables au spam et à l'abus (Mail Relay)** :
  * *À chercher* : Formulaire de contact ou d'inscription newsletter sans protection anti-bot (Honeypot, Turnstile/reCAPTCHA), sans Rate Limiting, ou permettant de personnaliser le destinataire/sujet de l'e-mail envoyé.
  * *Correction* : Ajouter un champ *Honeypot* invisible, un captcha non intrusif, un limiteur de débit par IP et figer les destinataires côté serveur.
* **Non-conformité Cookies & Traceurs (RGPD / ePrivacy)** :
  * *À chercher* : Scripts d'analyse ou de ciblage publicitaire (Google Analytics, Meta Pixel, Hotjar) chargés et déposant des cookies dès l'arrivée sur le site **avant** le consentement explicite de l'utilisateur ; absence de bouton *"Refuser tout"* au même niveau que *"Accepter tout"*.
  * *Correction* : Bloquer le chargement de tous les traceurs non essentiels tant que le consentement explicite n'a pas été enregistré, et permettre le retrait du consentement à tout moment.
* **Pages légales et informations obligatoires manquantes** :
  * *À chercher* : Absence de Mentions Légales, Politique de Confidentialité, CGV/CGU accessibles depuis le pied de page (`<footer>`) sur toutes les pages publiques.
  * *Correction* : Vérifier la présence et l'accessibilité des pages réglementaires selon la nature du site.

---

## 6. Bugs Logiques, Asynchronisme & Stabilité

### 6.1. Gestion des Valeurs et Cas Limites (Edge Cases)
* **Déréférencement de `null` ou `undefined`** :
  * *À chercher* : Accès chaînés non sécurisés (`article.author.avatar.url`) sur des données issues d'une API ou d'un CMS où un champ optionnel n'a pas été rempli.
  * *Correction* : Utiliser l'optional chaining (`?.`), des valeurs de repli (`??`) et typer strictement les champs optionnels.
* **Conditions aux limites sur les collections et chaînes** :
  * *À chercher* : Division par zéro sur des tableaux vides, chaînes très longues sans espace cassant le design mobile, dépassement des limites de colonnes SQL (`VARCHAR(255)`), emojis non supportés (`utf8` au lieu de `utf8mb4` sous MySQL).
  * *Correction* : Ajouter des gardes sur les collections vides, appliquer `overflow-wrap: break-word` et utiliser `utf8mb4`.
* **Erreurs de fuseaux horaires et de dates** :
  * *À chercher* : Manipulation de dates locales au lieu d'UTC, décalages d'un jour lors de la planification d'articles ou de rendez-vous CRM.
  * *Correction* : Stocker toutes les dates en UTC (ISO 8601) côté backend et formater selon le fuseau horaire de l'utilisateur à l'affichage.
* **Calculs financiers en virgule flottante** :
  * *À chercher* : Utilisation de `float` / `Number` pour calculer des paniers, TVA, remises ou montants de devis (`0.1 + 0.2 !== 0.3`).
  * *Correction* : Manipuler les montants en centimes (entiers) ou via une bibliothèque décimale exacte (`decimal.js`).

### 6.2. Asynchronisme, Concurrence et Mémoire
* **Conditions de concurrence (Race Conditions)** :
  * *À chercher* : Réponses d'autocomplétion ou de filtres arrivant dans le désordre et écrasant les résultats les plus récents ; double soumission de formulaires par double-clic.
  * *Correction* : Annuler les requêtes obsolètes (`AbortController`) et désactiver les boutons de soumission pendant l'état `isSubmitting`.
* **Promesses non gérées et erreurs silencieuses** :
  * *À chercher* : Appels `async` sans `await` ni `.catch()`, ou blocs `catch (err) {}` vides masquant les pannes.
  * *Correction* : Capturer toutes les erreurs, les journaliser avec contexte et afficher un message clair à l'utilisateur.
* **Fuites mémoire (Memory Leaks)** :
  * *À chercher* : `addEventListener`, `setInterval`, `ResizeObserver` ou souscriptions temps réel non nettoyés lors du démontage d'un composant.
  * *Correction* : Nettoyer systématiquement les écouteurs et timers dans les fonctions de cleanup.

---

## 7. Base de Données & Architecture Backend

### 7.1. Performance des Requêtes
* **Problème N+1** :
  * *À chercher* : Boucle exécutant une requête SQL/ORM à chaque itération (ex: charger les catégories de chaque article, les variantes de chaque produit, ou les contacts de chaque entreprise).
  * *Correction* : Utiliser le chargement groupé (`include`, `JOIN`, `DataLoader`).
* **Absence d'indexation** :
  * *À chercher* : Colonnes fréquemment filtrées ou triées (`slug`, `status`, `published_at`, `organization_id`, `category_id`, `email`) dépourvues d'index en base de données.
  * *Correction* : Ajouter les index simples et composites adaptés aux requêtes réelles.
* **Recherche plein texte lente (`LIKE '%terme%'`)** :
  * *À chercher* : Recherche de produits, d'articles ou de contacts utilisant `LIKE '%...%'` qui force un scan complet de la table.
  * *Correction* : Utiliser des index `FULLTEXT`, trigrammes (`pg_trgm`) ou un moteur de recherche dédié.
* **Absence de pagination** :
  * *À chercher* : Endpoints retournant toute une table (`findAll()`) sans limite.
  * *Correction* : Imposer une pagination par défaut (ex: `limit=25`, `maxLimit=100`).

### 7.2. Intégrité et Fiabilité des Données
* **Opérations critiques non atomiques** :
  * *À chercher* : Écritures multi-tables dépendantes exécutées sans transaction.
  * *Correction* : Encapsuler ces opérations dans une transaction (`BEGIN ... COMMIT / ROLLBACK`).
* **Contraintes d'intégrité référentielle manquantes** :
  * *À chercher* : Suppression d'un auteur, d'une catégorie ou d'un compte client provoquant des erreurs 500 ou des enregistrements orphelins.
  * *Correction* : Configurer explicitement `ON DELETE CASCADE` / `SET NULL` ou utiliser le *Soft Delete* (`deleted_at`).

---

## 8. Performance Frontend & Core Web Vitals

### 8.1. Chargement des Ressources et Médias
* **Images non optimisées** :
  * *À chercher* : Images lourdes en PNG/JPEG non compressées, absence de formats modernes (WebP/AVIF) et d'attributs `srcset` / `sizes` pour le responsive.
  * *Correction* : Servir des images dimensionnées, compressées et adaptatives.
* **Dégradation du LCP (Largest Contentful Paint)** :
  * *À chercher* : Image bannière (*Hero*) ou image principale de fiche produit chargée en `loading="lazy"` (retardant son affichage), ou polices web bloquant le rendu.
  * *Correction* : Appliquer `loading="eager"` et `fetchpriority="high"` sur l'image LCP et `font-display: swap` sur les polices.
* **Instabilité visuelle / CLS (Cumulative Layout Shift)** :
  * *À chercher* : Images, bannières cookies, encarts publicitaires ou blocs dynamiques sans dimensions réservées (`width`/`height` ou `aspect-ratio`), faisant sauter la page au chargement.
  * *Correction* : Réserver systématiquement l'espace avant le rendu.

### 8.2. JavaScript, CSS et Réseau
* **Bundles JavaScript surdimensionnés** :
  * *À chercher* : Éditeurs WYSIWYG, bibliothèques de graphiques ou SDK lourds inclus dans le bundle public des visiteurs alors qu'ils ne servent que dans l'interface d'administration.
  * *Correction* : Isoler strictement le code du back-office des routes publiques et utiliser le *Code Splitting* (`import()`).
* **Lenteur des listes et tableaux volumineux** :
  * *À chercher* : Rendu DOM de centaines de lignes dans le back-office ou le CRM sans virtualisation ni pagination.
  * *Correction* : Utiliser la virtualisation de listes (`@tanstack/react-virtual`) et la pagination serveur.
* **Requêtes réseau en cascade (Waterfalls)** :
  * *À chercher* : Appels API indépendants exécutés séquentiellement au lieu d'être parallélisés.
  * *Correction* : Paralléliser avec `Promise.all()` et mettre en cache les données de référence.

---

## 9. Interface Utilisateur (UI), UX & Responsive

### 9.1. Carences d'États d'Interface (Les 4 états obligatoires)
* **Absence d'état de chargement (Loading State)** :
  * *À chercher* : Écran blanc ou bouton inerte pendant le chargement d'une page, d'un filtre ou d'une sauvegarde.
  * *Correction* : Afficher des *Skeletons* ou indicateurs de chargement explicites.
* **Absence d'état vide (Empty State)** :
  * *À chercher* : Liste d'articles, panier, résultats de recherche ou tableau CRM vide s'affichant comme une zone blanche sans explication.
  * *Correction* : Afficher un message clair accompagné d'une action pertinente (*"Aucun résultat trouvé. Réinitialiser les filtres"*).
* **Absence d'état d'erreur (Error State)** :
  * *À chercher* : Échec réseau silencieux ou crash complet de l'interface (écran blanc).
  * *Correction* : Implémenter des *Error Boundaries* et des messages d'erreur actionnables (*"Réessayer"*).
* **Absence de retour d'action (Feedback utilisateur)** :
  * *À chercher* : Publication d'un article, ajout au panier ou modification d'une fiche sans confirmation visuelle.
  * *Correction* : Afficher des notifications (*Toasts*) et des états visuels immédiats.

### 9.2. Ergonomie, Formulaires et Responsive
* **Débordements horizontaux sur mobile** :
  * *À chercher* : Largeurs fixes en `px` dépassant `100vw`, tableaux d'administration non défilables horizontalement, ou URLs/e-mails longs cassant le conteneur.
  * *Correction* : Tester aux points de rupture (`320px`, `375px`, `768px`, `1280px`) et encadrer les tableaux dans des conteneurs `overflow-x: auto`.
* **Erreurs d'hydratation SSR (Hydration Mismatch)** :
  * *À chercher* : Rendu de valeurs dépendantes du navigateur (`window`, `localStorage`, `new Date()`, `Math.random()`) dès le premier rendu SSR, provoquant des erreurs console et un clignotement de l'interface.
  * *Correction* : Différer la lecture des API navigateur après le montage client (`useEffect`).
* **Perte de saisie et état des filtres** :
  * *À chercher* : Fermeture d'une page d'édition avec modifications non enregistrées sans avertissement ; perte des filtres et de la pagination au rechargement de la page.
  * *Correction* : Alerter avant de quitter un formulaire modifié (*beforeunload*) et synchroniser les filtres/tris dans l'URL (`searchParams`).

---

## 10. Accessibilité (a11y) & SEO Technique

### 10.1. Accessibilité (Normes WCAG 2.1 AA)
* **HTML non sémantique** :
  * *À chercher* : Utilisation de `<div onClick={...}>` au lieu de `<button>` ou `<a>` ; absence de balises structurantes (`<header>`, `<nav>`, `<main>`, `<article>`, `<footer>`).
  * *Correction* : Utiliser les balises HTML sémantiques natives.
* **Navigation clavier et gestion du focus** :
  * *À chercher* : Suppression de `outline: none` sans style de focus alternatif, focus non piégé dans les modales/tiroirs ouverts, absence de lien d'évitement (*"Aller au contenu principal"*).
  * *Correction* : Garantir un anneau de focus visible (`:focus-visible`), piéger le focus dans les modales et restaurer le focus à leur fermeture.
* **Alternatives textuelles, labels et contrastes** :
  * *À chercher* : Images sans attribut `alt`, boutons icônes sans `aria-label`, champs `<input>` sans `<label>`, contrastes texte/fond inférieurs à `4.5:1`.
  * *Correction* : Renseigner les attributs `alt` (ou `alt=""` pour les images purement décoratives), lier tous les labels et corriger les contrastes.

### 10.2. Référencement Naturel (SEO Technique)
* **Métadonnées dynamiques et balises sociales** :
  * *À chercher* : Pages partageant toutes le même `<title>` ou `<meta name="description">`, absence de balises Open Graph (`og:title`, `og:description`, `og:image`), Twitter Cards ou d'URL canonique (`<link rel="canonical">`) causant du contenu dupliqué (ex: URLs avec paramètres UTM ou filtres).
  * *Correction* : Générer dynamiquement des métadonnées uniques par page et pointer la balise `canonical` vers l'URL propre.
* **Hiérarchie des titres et données structurées (JSON-LD)** :
  * *À chercher* : Absence de `<h1>`, plusieurs `<h1>` par page, sauts de niveaux (`h1` -> `h4`), absence de données structurées Schema.org (`Article`, `Product`, `BreadcrumbList`, `Organization`).
  * *Correction* : Structurer logiquement les titres (`h1` à `h3`) et injecter les balises `application/ld+json` pertinentes.
* **Indexation, Sitemap, Robots.txt et Codes HTTP** :
  * *À chercher* : Pages d'administration (`/admin`, `/app`, `/login`, `/panier`) indexables par Google ; absence de `sitemap.xml` dynamique ou de `robots.txt` ; pages introuvables affichant "Page non trouvée" tout en renvoyant un code HTTP `200 OK` (*Soft 404*).
  * *Correction* : Bloquer l'indexation des zones privées (`noindex, nofollow`), générer un `sitemap.xml` à jour ne contenant que les pages publiques publiées (code `200`), et renvoyer un vrai statut HTTP `404` sur les routes inexistantes.

---

## 11. Qualité de Code, Maintenabilité & DevOps

### 11.1. Hygiène du Code Source
* **Contournement du typage et erreurs de lint** :
  * *À chercher* : Utilisation abusive de `any`, `@ts-ignore`, variables inutilisées, avertissements ESLint/linter ignorés.
  * *Correction* : Typer strictement les interfaces et résoudre tous les avertissements de compilation.
* **Code mort et fuite de données dans les logs** :
  * *À chercher* : `console.log()` laissés en production affichant des données sensibles (mots de passe, tokens, données clients RGPD), code commenté, composants inutilisés.
  * *Correction* : Supprimer le code mort et utiliser un logger structuré masquant automatiquement les champs sensibles (*PII redaction*).
* **Duplication et complexité excessive** :
  * *À chercher* : Logique métier dupliquée entre plusieurs routes/composants, fonctions monolithiques dépassant 100 lignes, valeurs magiques codées en dur.
  * *Correction* : Factoriser la logique métier dans des services dédiés et nommer explicitement les constantes.

### 11.2. Dépendances, Environnement et Exploitation
* **Vulnérabilités dans les dépendances tierces** :
  * *À chercher* : Paquets présentant des failles de sécurité connues (`npm audit`, `pip-audit`, `composer audit`).
  * *Correction* : Mettre à jour les dépendances vulnérables et vérifier la non-régression.
* **Validation des variables d'environnement** :
  * *À chercher* : Variables d'environnement lues sans vérification au démarrage (causant un crash tardif en production) ou absentes de `.env.example`.
  * *Correction* : Valider tout le schéma d'environnement au démarrage de l'application (ex: via `t3-env` ou Zod) et documenter `.env.example`.
* **Résilience en production et CI/CD** :
  * *À chercher* : Absence d'endpoint de santé (`/api/health`) vérifiant la base de données et le cache, absence de *Graceful Shutdown* (`SIGTERM`/`SIGINT`), absence de sauvegarde automatisée de la base de données et des médias, ou fichiers sensibles/temporaires (`.bak`, `.sql`, `.csv`) suivis dans Git.
  * *Correction* : Implémenter le *Graceful Shutdown*, ajouter un healthcheck complet et verrouiller le `.gitignore`.
