# Protocole de conception, réalisation et vérification

Ce protocole décrit une façon réutilisable de traiter un projet sans imposer de technologie. Toutes les responsabilités IA utilisent ChatGPT/Codex `gpt-6-luna` avec `reasoning_effort=medium`.

## 1. Comprendre avant de modifier

- Lire les consignes, le README, l’architecture, les scripts, les tests et l’état Git du projet.
- Comprendre le besoin utilisateur, les utilisateurs concernés, les contraintes et les résultats attendus.
- Respecter d’abord les objectifs explicitement demandés par l’utilisateur : ils passent avant les améliorations concurrentielles proposées par l’orchestrateur, sauf blocage ou conflit de spécification.
- Examiner les projets concurrents et dépôts GitHub pertinents quand cela aide réellement le projet. Repérer des fonctionnalités déjà éprouvées, étudier leur comportement, leur parcours utilisateur, leur intégration et les retours disponibles afin d’économiser du temps de conception et d’éviter de réinventer des solutions solides.
- Définir les contrats, décisions d’architecture et critères de vérification avant de répartir un changement transversal.

## 2. Concevoir et répartir

L’architecte-concepteur conserve le contexte global et prépare les grandes vagues exécutables. Il priorise d’abord la demande explicite de l’utilisateur, puis choisit les améliorations autonomes selon la loi de Pareto : chercher les quelques fonctionnalités ou chantiers qui produiront la plus grande part de valeur pour les utilisateurs, en tenant compte de l’impact, du coût, du risque, de la qualité et de l’adéquation au projet. Il peut constituer une feuille de route à partir de cette analyse et poursuivre avec les prochaines priorités pendant le budget disponible.

Les rôles sont distincts : l’architecte-concepteur planifie les grandes intégrations et donne des méga-vagues cohérentes; le testeur-coordinateur découpe chaque méga-vague, coordonne et audite la boucle fermée; les workers réalisent les objectifs complets et rendent compte au testeur. Après la planification, le mode multi-agent est systématique en phase de développement. Viser au moins trente minutes de travail utile par boucle (`NEON_MEGAWAVE_MIN_MINUTES=30`), avec trois workers par défaut et quatre uniquement si configuré et disponible. Les objectifs worker sont larges, complets et indépendants, avec chemins disjoints et critères explicites; ne pas lancer des tickets minuscules. Le testeur consolide son rapport ordinaire à l’architecte après la boucle, sans notification à chaque réponse worker. N’ajouter aucune durée artificielle; signaler immédiatement un blocage critique ou un VETO.

## 3. Tester et corriger

Le testeur-coordinateur vérifie les livrables groupés, les contrats entre modules, le diff et les commandes de validation du projet. Les défauts locaux peuvent être corrigés dans le périmètre défini. Les lacunes substantielles retournent au worker responsable; les désaccords d’architecture remontent à l’architecte dans le rapport consolidé, sauf blocage critique nécessitant une escalade immédiate.

Toute affirmation de validation doit correspondre à une commande réellement exécutée ou à une inspection réelle. Si une validation n’est pas disponible, l’indiquer clairement.

## 4. Améliorer avec discernement

Les références concurrentes, notamment les projets open source sur GitHub, servent de sources d’inspiration pour trouver les fonctionnalités qui apportent le plus de valeur et comprendre comment elles fonctionnent. Pour chaque idée retenue, l’orchestrateur compare son utilité pour les objectifs utilisateur, son impact, son coût de réalisation, les dépendances, les retours et la maturité de la référence. Il choisit les quelques améliorations au meilleur rapport valeur/coût, en s’appuyant sur Pareto, et explique pourquoi elles sont prioritaires.

L’objectif est d’intégrer harmonieusement le comportement utile dans l’architecture, le vocabulaire, les parcours, les composants et les conventions du projet courant, de sorte que la fonctionnalité semble native. L’inspiration accélère la conception et la réalisation, mais ne justifie ni une copie mécanique ni l’importation d’une interface ou d’un modèle étranger qui s’accorde mal au produit. Vérifier les licences et obligations avant toute réutilisation de code ou d’assets; préférer l’analyse du comportement et une implémentation propre lorsque seule l’idée fonctionnelle est reprise. Ne pas ajouter de fonctionnalités sans rapport ni remplacer des conventions établies sans raison.

## 5. Limites universelles

- Le dépôt racine est une infrastructure portable ; `workspace/` est local et entièrement ignoré.
- Chaque projet cible doit posséder son dépôt Git.
- Ne présumer d’aucun framework, langage, navigateur, base de données, pipeline CI ou déploiement.
- Les actions externes de publication et de déploiement requièrent une demande explicite.
- Ne jamais versionner les secrets, jetons, données OAuth, fichiers `.env` ou données générées.
