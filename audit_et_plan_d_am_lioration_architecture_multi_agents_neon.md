# Audit Technique & Cahier des Charges d'Amélioration — Structure Multi-Agents Autonome (`guomangu/chat` / Neon)

> **Statut : référentiel historique, non normatif.** Les constats, valeurs, noms de modules et TODO ci-dessous décrivent un état antérieur et peuvent être périmés. Ne pas les exécuter comme instructions opérationnelles sans vérifier le code courant. Les contrats actifs sont `README.md`, `prompt_orchestrator.md` et `docs/`; l'état de validation actuel est listé dans `docs/BENCHMARKS_AND_TESTS.md`. Les campagnes de test sont lancées seulement sur demande explicite.

> **Usage de ce document :** Ce document est destiné à être transmis **intégralement** à l'agent de développement autonome chargé de fiabiliser et d'optimiser la structure `Neon / codex-executor`.
>
> **Objectif système :** Permettre un développement autonome rapide, fiable et longue durée (multi-heures / multi-jours) avec des modèles **ChatGPT `reasoning_effort=medium`** (orchestrateur, testeur et workers) afin de maximiser l'économie de tokens, la vitesse d'exécution, l'apprentissage continu par projet et la stabilité opérationnelle.

---

## 0. Protocole Préalable Obligatoire pour l'Agent Autonome

Avant d'écrire la moindre ligne de code, l'agent chargé d'implémenter cette amélioration **DOIT** respecter les 4 règles suivantes :

1. **Audit direct du code existant (Vague 0) :** Lire et cartographier le comportement réel des fichiers suivants avant toute modification :
   - Configuration & environnement : `.env.example`, `env.sh`, `install.sh`, `codex-home/config.toml.example`
   - Serveur & exécution : `plugins/codex-executor/server/codex-runner.mjs` (82,5 Ko), `index.mjs` (28,1 Ko), `wave-pipeline.mjs` (18,6 Ko), `test-mcp.mjs` (19,7 Ko)
   - Scripts CLI : `bin/neon-loop-checkpoint` (10 Ko), `bin/neon-wait-jobs` (5,5 Ko), `bin/neon-handoff` (6,2 Ko), `bin/neon-doctor` (6,4 Ko), `bin/neon-prod-verify` (6,8 Ko), `bin/neon-project-init` (2,7 Ko), `bin/neon-codex`
   - Prompts & contrats : `prompt_orchestrator.md` (11,4 Ko), `plugins/codex-executor/rules/AGENTS.md`, `prompts/codex-worker.md`, `prompts/worker-output-schema.json`, `prompts/tester-output-schema.json`, `skills/codex-orchestrator/SKILL.md`
2. **Principe du Bootstrapping Sûr :** Travailler obligatoirement sur une branche dédiée (ex. `feat/neon-hardening-v2`) afin de ne jamais casser l'orchestrateur actif en cours d'exécution.
3. **Principe Fondamental « Harness > Prompt » :** Avec des modèles `medium`, **aucune contrainte critique (boucles infinies, horloge 20–30 min, limites de commandes, isolation de fichiers, plafonds de taille documentaire, masquage de secrets) ne doit reposer uniquement sur des consignes dans un prompt**. Toute règle vitale doit être imposée par du **code déterministe** dans le runtime (`server/*.mjs` et `bin/neon-*`).
4. **Validation mécanique (historique) :** La suite de tests nommée dans ce document est une cible de validation, pas une autorisation permanente d'exécuter des tests. La politique active de validation figure dans `docs/BENCHMARKS_AND_TESTS.md`.

---

## 1. Inventaire des Carences Critiques et Risques Structurels

### 1.1 Boucles infinies et surplace non détectés (Incident avéré : $\ge 10$ répétitions / 30 min perdues)
- **Diagnostic :** L'agent a pu exécuter les mêmes actions au moins 10 fois d'affilée pendant 30 minutes sans interruption.
- **Facteurs structurels identifiés dans `.env.example` :**
  - `NEON_WORKER_TIMEOUT_SEC=3600` (60 minutes avant arrêt forcé d'un worker).
  - `CODEX_DEFAULT_MAX_COMMANDS=500` (un worker peut lancer jusqu'à 500 commandes dans une seule session).
  - `CODEX_APPROVAL_POLICY=never` (aucun frein humain ; en l'absence de disjoncteur logiciel, une erreur récurrente brûle du temps et des tokens jusqu'au timeout).
  - `NEON_MEGAWAVE_MIN_MINUTES=30` : même avec la note « Ne jamais ajouter de travail artificiel », un modèle `medium` interprète facilement une durée minimale visée comme un objectif à atteindre, ce qui favorise le *busy-looping* (re-vérifications inutiles, polling répété, micro-ajustements stériles).
- **Risque :** Gaspillage massif de tokens, blocage silencieux pendant 30 à 60 minutes, pollution du contexte jusqu'à saturation.

### 1.2 Dérive temporelle et non-respect de la cadence de l'orchestrateur (20–30 min selon `.env`)
- **Diagnostic :** L'orchestrateur doit être rappelé/consulté toutes les 20 à 30 minutes selon la configuration locale `.env` (absente de Git), mais l'IA oublie régulièrement cette cadence.
- **Causes racines :**
  1. Un LLM n'a **aucune horloge interne fiable** : il ne « sent » pas passer 20 minutes entre deux appels d'outils ou lors d'une attente longue.
  2. Si `neon-wait-jobs` ou un worker hérite de `NEON_WORKER_TIMEOUT_SEC=3600`, le processus peut attendre jusqu'à 60 minutes sans jamais rendre la main à l'orchestrateur.
  3. `.env` n'étant pas versionné, l'IA peut se référer à `.env.example` ou à un état mémorisé obsolète après une rotation de contexte (`neon-handoff`).
- **Risque :** Perte de gouvernance globale, dérive du plan projet, workers livrés à eux-mêmes bien au-delà de la fenêtre de contrôle prévue.

### 1.3 Inadéquation de la gestion du contexte pour des modèles `ChatGPT medium` (*Context Rot*)
- **Observations chiffrées dans le dépôt :**
  - `CODEX_AUTO_ROTATE_TOKENS=185000` : seuil de rotation **beaucoup trop élevé** pour un modèle `medium`. Au-delà de 60 000 à 80 000 tokens (surtout remplis de logs de terminal et de diffs), l'attention se dégrade fortement : le modèle oublie `AGENTS.md`, ignore la cadence, répète des commandes déjà échouées et perd le fil global.
  - `CODEX_LANE_IDLE_MINUTES=150` (2h30) : conserver des contextes de voies vivants aussi longtemps favorise l'accumulation d'hypothèses périmées et coûte cher en tokens d'entrée à chaque tour.
  - Poids documentaire élevé : `prompt_orchestrator.md` pèse **11,4 Ko** et `documentation_d_audit_et_de_correction_webV2.md` pèse **35,7 Ko**. Injecter ces volumes en continu dans des modèles `medium` dilue les règles prioritaires et gaspille le budget de tokens.

### 1.4 Monolithe serveur difficile à maintenir par un agent `medium`
- **Observation :** `plugins/codex-executor/server/codex-runner.mjs` pèse **82 493 octets** (~2 000+ lignes dans un seul fichier), aux côtés de `index.mjs` (28,1 Ko) et `wave-pipeline.mjs` (18,6 Ko).
- **Risque :** Lorsqu'un modèle `medium` doit diagnostiquer ou faire évoluer un fichier monolithique de 82 Ko, le taux de régressions silencieuses, d'éditions partielles cassées et la consommation de tokens par lecture explosent.

### 1.5 Isolation fragile des 3 workers en parallèle (`CODEX_MAX_CONCURRENCY=3`)
- **Observation :** Le mode sandbox est `workspace-write` et l'architecture repose sur « 3 workers sur des voies disjointes ».
- **Risque :** Si la séparation des fichiers est uniquement déclarative (dans le prompt), un modèle `medium` finit inévitablement par modifier un fichier partagé (`package.json`, lockfile, schéma de base de données, routeur, utilitaire commun). Cela provoque des écrasements silencieux, des conflits de compilation et des échecs de tests faussement attribués à un autre worker.

### 1.6 Risque de ping-pong infini Workers / Testeur et fragilité QA Navigateur
- **Observation :** Le testeur audite les 3 workers de manière groupée et peut s'appuyer sur `NEON_BROWSEROS_MCP_URL` (`127.0.0.1:9010`) et `NEON_CDP_URL` (`127.0.0.1:9222`).
- **Risques :**
  - Sans plafond strict d'allers-retours de correction par vague, un bug mal compris crée un cycle infini `Worker -> Testeur -> Worker -> Testeur`.
  - Un modèle `medium` testeur qui se fie au résumé textuel d'un worker plutôt qu'à des sorties de commandes réelles valide des faux positifs.
  - Des processus zombies (serveur de dev bloqué, onglets Chrome/CDP figés, ports occupés) font échouer des vagues entières sans auto-guérison.

### 1.7 Reprise après crash, état non atomique et faible observabilité
- **Risques :**
  - En session de 6 heures ou multi-jours (`NEON_DEV_HOURS=6`), un crash réseau, un kill OS ou une rotation de tokens peut laisser des jobs en état `running` fantôme ou faire ré-exécuter une tâche déjà terminée.
  - Sans journal structuré (JSONL) ni métriques synthétiques par vague (temps, tokens, commandes, diff, cause d'arrêt), l'humain met 30 minutes à détecter une anomalie.

### 1.8 Sécurité, fuite de secrets et principe du moindre privilège
- **Observation :** `CODEX_APPROVAL_POLICY=never` avec `.env` pouvant contenir `GITHUB_TOKEN`, `NEON_TESTER_ADMIN_EMAIL` et `NEON_TESTER_ADMIN_PASSWORD`.
- **Risques :**
  - Un worker qui exécute `env`, `printenv`, ou qui logue une erreur HTTP peut exposer un secret dans son transcript ou son fichier de handoff.
  - Les workers de code n'ont pas besoin des identifiants QA ni du `GITHUB_TOKEN` (sauf outil dédié).

### 1.9 Amnésie inter-vagues et désorientation dans la documentation des projets (`workspace/<projet>/`)
- **Diagnostic :** Dans le dossier `workspace/`, chaque projet dispose de son propre dossier de travail. Sans mémoire d'apprentissage structurée et maintenue à jour dans ce dossier de travail :
  1. **Répétition chronique des mêmes erreurs :** Après chaque rotation de tokens (`neon-handoff`) ou d'une vague à l'autre, un nouveau worker ou testeur retombe dans les mêmes pièges propres au projet (commandes de build subtiles, particularités d'API, dépendances fragiles, faux bugs déjà résolus).
  2. **Entropie documentaire (« l'IA se perd dans les docs ») :** À l'inverse, si chaque agent crée librement des fichiers Markdown ou ajoute du texte sans gouvernance, la documentation devient rapidement redondante, contradictoire, obsolète et trop volumineuse. Un modèle `ChatGPT medium` perd alors le fil, lit des règles périmées qui contredisent le code actuel et prend de mauvaises décisions.
- **Exigence critique :** Les apprentissages doivent être capturés automatiquement par tous les agents (workers, testeurs, orchestrateur), mais **seul l'orchestrateur** (assisté par un linter déterministe) consolide, nettoie et restructure la documentation pour qu'elle reste courte, cohérente, synchronisée avec le code et immédiatement lisible.

---

## 2. Spécifications Techniques des Solutions à Implémenter

### 2.1 Disjoncteur Anti-Boucle & Watchdog de Progression (`loop-guard.mjs`)

Créer un module déterministe `plugins/codex-executor/server/loop-guard.mjs` intégré au cœur de `codex-runner.mjs` et `wave-pipeline.mjs`.

1. **Empreinte d'action (Action Fingerprinting) :**
   - À chaque commande shell ou appel d'outil exécuté par un agent, calculer un hash normalisé :
     `fingerprint = sha256(normalize(tool_or_command) + "|" + exit_code + "|" + normalize(stderr_head_200))`
   - Normaliser les éléments variables (timestamps, PIDs, chemins temporaires, numéros de port éphémères) pour détecter les répétitions *sémantiquement identiques*.
2. **Règle des 3 frappes (3-Strike Circuit Breaker) :**
   - **2 occurrences identiques** dans une fenêtre glissante de 12 actions -> injecter un message système ferme : `[LOOP_WARNING] Action identique répétée 2 fois sans changement de résultat. Interdiction de la relancer : changez d'hypothèse ou retournez status="blocked".`
   - **3 occurrences identiques** OU **cycle alterné `A -> B -> A -> B -> A -> B`** (période 2 ou 3 répétée 3 fois) -> **arrêt immédiat du processus** (`SIGTERM` puis `SIGKILL` sur tout le groupe de processus `-pid`) et retour structuré :
     ```json
     {
       "status": "failed_loop_detected",
       "loop_pattern": ["cmd_A", "cmd_B"],
       "occurrences": 3,
       "last_error_excerpt": "...",
       "recommended_action": "escalate_to_orchestrator"
     }
     ```
3. **Watchdog d'absence de progrès (Zero-Progress Guard) :**
   - Toutes les `CODEX_PROGRESS_CHECK_INTERVAL_SEC` secondes (défaut : `300`, soit 5 min) ou toutes les 15 commandes :
     - Calculer une empreinte de l'état de travail (`git status --porcelain` + hash du `git diff` + hash des résultats de tests).
     - Si l'empreinte de travail n'a pas changé pendant `CODEX_MAX_NO_PROGRESS_SEC` (défaut : `480`, soit 8 min) ET qu'aucun téléchargement/build long connu n'est actif -> **interruption automatique** avec `status: "failed_no_progress"`.
4. **Détection d'erreurs identiques en cascade :**
   - Si 4 commandes consécutives échouent avec le même `exit_code` et une signature d'erreur similaire -> arrêt anticipé au lieu d'attendre les 500 commandes.
5. **Plafonds réalistes par exécution :**
   - Réduire `CODEX_DEFAULT_MAX_COMMANDS` par défaut à **`100`** (configurable par type de tâche : `60` pour un fix ciblé, `120` pour une grosse feature).
   - Réduire le timeout individuel par tâche (`NEON_WORKER_TIMEOUT_SEC`) à **`1200`–`1500` secondes (20–25 min)** maximum afin qu'un worker ne dépasse jamais la cadence de l'orchestrateur.

### 2.2 Horloge Déterministe, Cadence Orchestrateur 20–30 min et Lecture Sûre de `.env`

Ne plus jamais demander au LLM de « penser à respecter 20–30 minutes ». Déplacer 100 % du temps réel dans le code.

1. **Nouvelles variables canoniques dans `.env.example` et `env.sh` :**
   - `NEON_ORCHESTRATOR_INTERVAL_MIN=20` (cadence cible de rappel orchestrateur)
   - `NEON_ORCHESTRATOR_MAX_INTERVAL_MIN=30` (plafond absolu avant réveil forcé)
   - `NEON_HEARTBEAT_SEC=60` (mise à jour du fichier de vie d'un job)
2. **Projection sécurisée de `.env` vers `.neon/runtime-config.json` :**
   - Dans `env.sh` (et au démarrage de `index.mjs` / `neon-loop-checkpoint`), charger `.env` s'il existe, fusionner avec les valeurs par défaut, puis écrire `.neon/runtime-config.json` contenant **uniquement les paramètres opérationnels non sensibles** (budgets temps, cadence 20–30 min, concurrence, seuils de rotation, limites de commandes, plafonds documentaires).
   - Exclure formellement tout secret (`GITHUB_TOKEN`, `*_PASSWORD`, `*_SECRET`, `*_KEY`, `*_TOKEN`).
   - L'orchestrateur et tous les scripts `bin/neon-*` lisent `.neon/runtime-config.json` comme unique source de vérité active (jamais `.env.example`).
3. **Plafonnement dur de `bin/neon-wait-jobs` :**
   - Modifier `neon-wait-jobs` pour que son délai d'attente maximal soit borné par :
     `effective_wait = min(requested_wait, NEON_ORCHESTRATOR_INTERVAL_MIN * 60, remaining_session_budget_sec)`
   - Si les workers ne sont pas terminés à l'échéance (ex. 20 min), `neon-wait-jobs` **rend obligatoirement la main** avec un code retour explicite et un rapport JSON : `status: "orchestrator_tick_due"`, liste des jobs actifs, durée écoulée, dernier progrès observé (`last_git_diff_at`), et temps restant dans `NEON_DEV_HOURS`.
4. **Superviseur de boucle externe (`bin/neon-supervisor` ou mode daemon dans `neon-loop-checkpoint`) :**
   - Implémenter un script déterministe (Bash ou Node) qui pilote la boucle longue durée :
     - Maintient un horodatage persistant dans `.neon/state.json` (`session_started_at`, `last_orchestrator_run_at`, `next_orchestrator_due_at`).
     - Réveille l'orchestrateur dès que **l'une** des conditions suivantes est vraie :
       1. Une vague complète (workers + testeur) vient de se terminer.
       2. Un disjoncteur s'est déclenché (`failed_loop_detected`, `failed_no_progress`, crash).
       3. Le délai `NEON_ORCHESTRATOR_INTERVAL_MIN` (20 min) est écoulé (avec garde-fou dur à `NEON_ORCHESTRATOR_MAX_INTERVAL_MIN` = 30 min).
     - Arrête proprement la session quand `elapsed_hours >= NEON_DEV_HOURS` en exécutant un checkpoint final propre (`neon-handoff`).
5. **Requalification de `NEON_MEGAWAVE_MIN_MINUTES` :**
   - Remplacer la sémantique ambiguë de « durée minimale à atteindre » par un guide de dimensionnement du backlog (`NEON_TARGET_WAVE_SIZE_MIN=20`, `NEON_TARGET_WAVE_SIZE_MAX=30`).
   - Règle dure dans le runtime : **si une vague termine proprement en 10 minutes avec tous les tests verts, on valide et on enchaîne immédiatement sur la vague suivante** (aucune attente artificielle).

### 2.3 Optimisation Mémoire & Budget Tokens Spécial `ChatGPT medium`

1. **Rotation précoce et « Fresh Context per Wave » :**
   - Abaisser `CODEX_AUTO_ROTATE_TOKENS` de `185000` à **`70000`** (plage optimale pour `medium` : 60 000 à 80 000 tokens).
   - Abaisser `CODEX_LANE_IDLE_MINUTES` de `150` à **`45`** (évite de réutiliser des threads obsolètes et encombrés).
   - Imposer un **contexte neuf à chaque vague** pour les workers et le testeur, alimenté uniquement par un **dossier de tâche compact** ($\le 3\,000$ tokens : contrat, fichiers autorisés, apprentissages projet pertinents pour ces chemins, objectifs vérifiables, résumé de l'état courant).
2. **Troncature intelligente des sorties de commandes dans `codex-runner.mjs` :**
   - Chaque commande qui produit plus de `4000` caractères (ex. `npm install`, stacktraces géantes, logs de build) doit être :
     - Enregistrée intégralement dans `.neon/logs/<job_id>/<cmd_seq>.log`.
     - Renvoyée au LLM sous forme résumée : `exit_code` + 30 premières lignes + 50 dernières lignes + chemin du fichier log complet + nombre de lignes omises.
   - Gain attendu : **40 % à 70 % d'économie de tokens** et réduction drastique du *context rot*.
3. **Chargement progressif de la documentation (*Progressive Disclosure*) :**
   - Ne jamais charger `documentation_d_audit_et_de_correction_webV2.md` (35,7 Ko) en entier dans le prompt système.
   - Scinder ce document (ou créer un index `docs/AUDIT_INDEX.md` de $\le 1\,500$ octets) listant les sections avec leurs numéros de lignes/fichiers, pour que le testeur ou l'orchestrateur ne lise que la section pertinente au besoin.
   - Réduire `prompt_orchestrator.md` (actuellement 11,4 Ko) à un **noyau opérationnel concis** ($\le 4\,500$ octets) en déplaçant les procédures rares ou exemples dans des fichiers de référence chargés à la demande.

### 2.4 Modularisation de `codex-runner.mjs` (82,5 Ko) & Fiabilité Processus

Découper `plugins/codex-executor/server/codex-runner.mjs` en modules courts ($\le 300$–$400$ lignes chacun) et testables unitairement :
- `server/config-runtime.mjs` : lecture `.env` / `.neon/runtime-config.json`, validation des bornes min/max.
- `server/loop-guard.mjs` : fingerprinting, 3-strike breaker, détection de cycles A-B-A-B, zero-progress watchdog.
- `server/process-exec.mjs` : exécution détachée (`detached: true`), kill propre de tout l'arbre de processus (`process.kill(-pid)`), troncature + archivage logs, redaction de secrets.
- `server/lane-isolation.mjs` : gestion des `git worktree`, vérification `allowed_paths`, fusion/cherry-pick contrôlé.
- `server/state-store.mjs` : machine à états finie (FSM), écriture atomique (`writeFile(tmp)` + `rename`), leases/TTL des jobs, journal append-only `.neon/events.jsonl`.
- `server/doc-gardener.mjs` : collecte des apprentissages dans la boîte d'entrée projet (`learnings-inbox.jsonl`), audit mécanique de cohérence documentaire (liens/chemins cassés, plafonds de taille, doublons) et déclenchement de la curation par l'orchestrateur.
- `server/codex-runner.mjs` : façade légère d'orchestration des appels Codex utilisant les modules ci-dessus.

### 2.5 Isolation Réelle des 3 Workers Parallèles (`git worktree` + Ownership Guard)

1. **Isolation par `git worktree` :**
   - Pour chaque vague $W$ et chaque worker $L \in \{1, 2, 3\}$, créer un worktree dédié dans `.neon/worktrees/w<W>-lane-<L>` sur une branche `neon/w<W>-lane-<L>` basée sur le commit de départ de la vague.
   - Chaque worker travaille dans son propre répertoire sans aucun risque de collision d'écriture ni d'interférence sur `git status`.
2. **Déclaration stricte de périmètre (`allowed_paths`) :**
   - Chaque tâche générée par l'orchestrateur inclut :
     ```json
     {
       "lane_id": "lane-1",
       "allowed_paths": ["src/auth/**", "tests/auth/**"],
       "readonly_paths": ["package.json", "prisma/schema.prisma"]
     }
     ```
   - À la clôture du worker, `lane-isolation.mjs` contrôle `git diff --name-only` : toute modification hors `allowed_paths` est rejetée automatiquement avant merge.
3. **Phase d'intégration déterministe avant QA :**
   - Avant de lancer le testeur, `wave-pipeline.mjs` fusionne les branches des 3 lanes dans une branche d'intégration `neon/w<W>-integration`, exécute un build/typecheck rapide, et en cas de conflit git, déclenche une micro-tâche dédiée de résolution de conflit plutôt que de laisser le testeur auditer un arbre cassé.

### 2.6 Durcissement de la Boucle QA (Testeur) et Nettoyage Environnement

1. **Plafond strict de cycles de correction :**
   - Ajouter `NEON_MAX_FIX_ROUNDS_PER_WAVE=2` dans `.env.example`.
   - Après 2 tours de correction infructueux sur un même défaut, marquer le défaut `QUARANTINED`, documenter la reproduction minimale et rendre la main à l'orchestrateur pour replanification (ou escalade), afin d'empêcher tout ping-pong infini.
2. **QA orientée preuves mécaniques (Evidence-First) :**
   - Enrichir `plugins/codex-executor/prompts/tester-output-schema.json` pour exiger sur chaque critère validé :
     - `command_executed` (commande exacte lancée)
     - `exit_code` (entier)
     - `evidence_excerpt` (extrait court de sortie réelle ou chemin capture/log)
     - `verdict` (`PASS` | `FAIL` | `BLOCKED_ENV`)
   - Refuser automatiquement dans `wave-pipeline.mjs` tout rapport testeur contenant `PASS` sans preuve mécanique associée.
3. **Pré-vol automatique (`neon-doctor --preflight`) :**
   - Avant chaque vague, vérifier automatiquement : espace disque disponible, état Git propre, absence de processus zombies sur les ports applicatifs / CDP (`9222`) / BrowserOS (`9010`), présence et validité de `.neon/runtime-config.json`.

### 2.7 Machine à États Finie (FSM), Observabilité et Redaction des Secrets

1. **FSM persistée dans `.neon/state.json` (écriture atomique) :**
   - États autorisés : `IDLE` -> `PREFLIGHT` -> `ORCHESTRATOR_PLAN` -> `WORKERS_RUNNING` -> `INTEGRATING` -> `TESTING` -> `FIXING` -> `DOC_CURATION` -> `CHECKPOINT` -> `COMPLETED` / `HALTED_BUDGET` / `HALTED_ERROR`.
   - Chaque transition écrit une ligne dans `.neon/events.jsonl` avec : `timestamp_utc`, `wave_id`, `state_from`, `state_to`, `duration_sec`, `tokens_used`, `commands_count`, `reason`.
2. **Commande de supervision instantanée (`bin/neon-status`) :**
   - Affiche en moins de 15 lignes : état FSM actuel, temps écoulé / budget `NEON_DEV_HOURS`, minutes depuis le dernier tick orchestrateur, statut des 3 workers, nombre d'alertes `loop-guard`, santé de la documentation projet (`doc-gardener`), et consommation tokens estimée.
3. **Masquage des secrets et protection Git :**
   - Filtrer systématiquement les valeurs de toutes les variables sensibles de `.env` dans toute sortie envoyée au LLM ou écrite dans `.neon/logs/`.
   - Ne transmettre `NEON_TESTER_ADMIN_*` qu'au processus du testeur, et `GITHUB_TOKEN` qu'aux outils explicitement autorisés (`neon-github-harvester`, opérations Git distantes).

### 2.8 Mémoire d'Apprentissage Automatique par Projet (`workspace/<projet>/`) & Gouvernance Documentaire Anti-Dispersion

Chaque projet développé dans `workspace/<projet>/` doit accumuler automatiquement son propre savoir opérationnel pour **ne jamais répéter deux fois la même erreur**, tout en garantissant que la documentation reste **ultra-lisible, compacte et strictement synchronisée** pour des modèles `ChatGPT medium`.

#### 2.8.1 Structure canonique initialisée automatiquement par `bin/neon-project-init`
À l'initialisation (ou dès le pré-vol si absente), créer dans chaque dossier de travail `workspace/<projet>/` une arborescence documentaire normalisée et strictement bornée :

```text
workspace/<projet>/
└── docs/
    └── ai/
        ├── INDEX.md                 # Point d'entrée UNIQUE (<= 1 500 octets) — carte mentale & table de routage par domaine/chemin
        ├── ARCHITECTURE_MAP.md      # Carte synthétique du projet, stack, commandes build/test, invariants (<= 3 500 octets)
        ├── PITFALLS_AND_FIXES.md    # Erreurs déjà rencontrées -> cause racine -> règle anti-récidive (<= 4 000 octets)
        ├── BEST_PRACTICES.md        # Conventions validées, patterns imposés, règles QA propres au projet (<= 3 500 octets)
        ├── domains/                 # Optionnel : micro-fiches spécialisées (<= 2 500 octets chacune, ex. auth.md, db.md, qa-browser.md)
        └── .inbox/
            └── learnings.jsonl      # File d'attente append-only où le runtime dépose les apprentissages bruts des agents
```

#### 2.8.2 Flux de capture sans conflits (Workers, Testeur et Orchestrateur)
Pour éviter que 3 workers parallèles ne créent des conflits Git ou n'encombrent les fichiers Markdown de notes redondantes :
1. **Écriture en lecture seule pour les workers/testeurs sur `docs/ai/*.md` :** Les workers et le testeur **ne modifient pas directement** les fichiers Markdown consolidés de `docs/ai/`.
2. **Champ obligatoire `learnings` dans les schémas de sortie :**
   - Étendre `worker-output-schema.json` et `tester-output-schema.json` avec un tableau structuré `learnings` (vide `[]` si rien de nouveau à signaler, jamais de remplissage artificiel) :
     ```json
     {
       "learnings": [
         {
           "kind": "PITFALL | BEST_PRACTICE | INVARIANT | ENV_QUIRK",
           "scope_paths": ["src/api/**", "prisma/**"],
           "symptom": "prisma generate échoue en worktree si NODE_ENV=production",
           "root_cause": "Les devDependencies ne sont pas résolues dans le contexte de build local",
           "rule": "Toujours exécuter `NODE_ENV=development npx prisma generate` avant les tests d'intégration.",
           "evidence_cmd": "NODE_ENV=development npx prisma generate (exit 0)",
           "confidence": "HIGH | MEDIUM"
         }
       ]
     }
     ```
3. **Collecte automatique par le runtime (`wave-pipeline.mjs`) :**
   - À chaque fin de worker, fin de testeur, incident `loop-guard` (`failed_loop_detected` / `failed_no_progress`) ou décision d'architecture de l'orchestrateur, le runtime ajoute automatiquement les entrées normalisées (avec `wave_id`, `role`, `timestamp_utc`, `commit_sha`) dans `workspace/<projet>/docs/ai/.inbox/learnings.jsonl`.
   - Même un worker qui échoue ou se bloque laisse ainsi une trace exploitable pour que le suivant ne refasse pas la même erreur.

#### 2.8.3 Gouvernance, Restructuration et Compaction par l'Orchestrateur (`DOC_CURATION`)
Pour empêcher l'IA de se perdre dans la documentation à mesure que le projet évolue :
1. **Propriétaire unique :** **Seul l'orchestrateur** a le droit de réécrire et restructurer `workspace/<projet>/docs/ai/*.md`.
2. **Déclenchement déterministe (via `server/doc-gardener.mjs`) :**
   La phase FSM `DOC_CURATION` est déclenchée automatiquement dès que l'une de ces conditions est détectée :
   - `learnings.jsonl` contient $\ge 3$ nouvelles entrées non traitées (ou $\ge 1$ incident critique `failed_loop_detected`).
   - Un changement architectural majeur vient d'être mergé (renommage de dossier, changement de dépendance, refonte schéma/API).
   - Un fichier de `docs/ai/` dépasse son plafond d'octets (`NEON_DOC_MAX_BYTES=4000`) ou contient des chemins de fichiers qui n'existent plus dans le dépôt.
   - Tous les `NEON_DOC_CURATION_EVERY_WAVES` vagues (défaut : `2`).
3. **Protocole strict de restructuration par l'orchestrateur :**
   - **Dédupliquer & fusionner :** Regrouper les erreurs proches en **une seule règle claire et actionnable** (format `Si X -> Faire Y / Ne jamais faire Z`).
   - **Élaguer l'obsolète :** Supprimer ou archiver (dans `docs/ai/archive/YYYY-MM.md`, jamais lu par défaut) toute règle qui concerne du code supprimé, refactorisé ou une erreur définitivement rendue impossible par le code.
   - **Scinder proprement si nécessaire :** Si `PITFALLS_AND_FIXES.md` ou `BEST_PRACTICES.md` approche son plafond, déplacer les détails d'un sous-système vers `docs/ai/domains/<domaine>.md` et mettre à jour la table de routage dans `INDEX.md`.
   - **Maintenir `INDEX.md` ultra-court ($\le 1\,500$ octets) :** `INDEX.md` doit lister chaque fichier, son périmètre (`scope_paths`), sa date de dernière vérification et un résumé d'une ligne.
   - **Vider/marquer l'inbox :** Archiver les lignes traitées de `learnings.jsonl` afin qu'elles ne soient pas retraitées au cycle suivant.
4. **Injection sélective par chemin (Zero-Noise Context Injection) :**
   - Lorsque l'orchestrateur ou `wave-pipeline.mjs` prépare le dossier de tâche d'un worker pour `allowed_paths`, il lui injecte **uniquement** :
     1. `docs/ai/INDEX.md` ($\le 1\,500$ octets)
     2. Les entrées de `PITFALLS_AND_FIXES.md`, `BEST_PRACTICES.md` et `docs/ai/domains/*.md` dont le périmètre correspond aux `allowed_paths` du worker.
   - Résultat : le worker reçoit exactement les 5 à 10 pièges critiques de sa zone en $< 1\,500$ tokens, sans jamais se noyer dans 40 Ko de documentation hors sujet.
5. **Linter documentaire déterministe (`bin/neon-doc-lint` / `server/doc-gardener.mjs`) :**
   - Vérifie automatiquement après chaque curation :
     - Aucun fichier actif de `docs/ai/` ne dépasse son quota d'octets.
     - Tous les chemins de code cités entre backticks (ex. `` `src/auth/login.ts` ``) existent réellement dans le dépôt (détection immédiate de documentation périmée).
     - Tous les fichiers présents dans `docs/ai/` et `docs/ai/domains/` sont bien référencés dans `INDEX.md` (zéro fichier orphelin).
     - Aucun secret n'a fuité dans les fiches d'apprentissage.

### 2.9 Tableau des Réglages Recommandés pour `.env.example`

| Variable | Valeur actuelle | Valeur recommandée (`medium`) | Justification |
| :--- | :--- | :--- | :--- |
| `NEON_DEV_HOURS` | `6` | `6` (inchangé) | Budget global de session respecté par le superviseur |
| `NEON_ORCHESTRATOR_INTERVAL_MIN` | *(absent)* | `20` | Cadence cible de réveil déterministe de l'orchestrateur |
| `NEON_ORCHESTRATOR_MAX_INTERVAL_MIN` | *(absent)* | `30` | Plafond dur infranchissable avant réveil forcé |
| `NEON_WORKER_TIMEOUT_SEC` | `3600` (60 min) | `1200` (20 min) | Empêche un worker de monopoliser plus d'un cycle orchestrateur |
| `NEON_MEGAWAVE_MIN_MINUTES` | `30` | *(remplacé par `NEON_TARGET_WAVE_SIZE_MIN=20`)* | Supprime l'incitation au surplace artificiel |
| `CODEX_AUTO_ROTATE_TOKENS` | `185000` | `70000` | Préserve la précision d'un modèle `medium` et évite le *context rot* |
| `CODEX_LANE_IDLE_MINUTES` | `150` | `45` | Évite la réutilisation de contextes pollués |
| `CODEX_DEFAULT_MAX_COMMANDS` | `500` | `100` | Coupe net les dérives d'exécution répétitive |
| `CODEX_MAX_REPEAT_ACTIONS` | *(absent)* | `3` | Déclencheur du disjoncteur anti-boucle (3-Strike Rule) |
| `CODEX_MAX_NO_PROGRESS_SEC` | *(absent)* | `480` (8 min) | Coupe un worker bloqué sans diff ni avancement |
| `NEON_MAX_FIX_ROUNDS_PER_WAVE` | *(absent)* | `2` | Empêche le ping-pong infini Workers / Testeur |
| `CODEX_MAX_OUTPUT_CHARS` | *(absent)* | `4000` | Troncature des logs renvoyés au LLM (économie majeure de tokens) |
| `NEON_DOC_MAX_BYTES` | *(absent)* | `4000` | Plafond de taille par fiche active dans `workspace/<projet>/docs/ai/` |
| `NEON_DOC_INDEX_MAX_BYTES` | *(absent)* | `1500` | Garantit un `INDEX.md` lisible d'un seul coup d'œil |
| `NEON_DOC_CURATION_EVERY_WAVES` | *(absent)* | `2` | Fréquence maximale avant curation/restructuration forcée par l'orchestrateur |

---

## 3. Bonnes Pratiques à Injecter dans les Règles et Prompts de l'IA

Les règles ci-dessous sont formulées pour être **courtes, impératives et directement intégrables** dans `plugins/codex-executor/rules/AGENTS.md`, `prompt_orchestrator.md`, `prompts/codex-worker.md` et `skills/codex-orchestrator/SKILL.md`.

### 3.1 Règles pour l'Orchestrateur (`prompt_orchestrator.md` & `SKILL.md`)
1. **Source de vérité unique :** Au début de chaque cycle, lire `.neon/runtime-config.json`, le dernier snapshot de `neon-loop-checkpoint` et `workspace/<projet>/docs/ai/INDEX.md`. Ne jamais supposer les durées, l'architecture ou les limites de mémoire.
2. **Respect mécanique de la cadence 20–30 min :** Ne jamais lancer d'attente dépassant `NEON_ORCHESTRATOR_INTERVAL_MIN`. Découper les vagues pour qu'elles soient cohérentes et livrables dans une fenêtre de 15 à 25 minutes.
3. **Zéro remplissage artificiel :** Si une vague réussit en moins de 20 minutes, enregistrer le checkpoint, mettre à jour le backlog et lancer immédiatement la vague suivante.
4. **Contrats de tâches stricts pour les 3 workers :** Chaque mandat de worker doit spécifier exactement :
   - Objectif mesurable unique (1 à 3 sous-livrables max)
   - `allowed_paths` (voies strictement disjointes entre les 3 workers)
   - Les fiches/règles exactes de `workspace/<projet>/docs/ai/` pertinentes pour ce périmètre
   - Commande de vérification locale exacte que le worker doit exécuter avant de rendre la main
   - Critères de fin (`Definition of Done`)
5. **Gestion des escalades :** Si un worker revient avec `failed_loop_detected`, `failed_no_progress` ou `blocked`, **interdiction de relancer la même tâche à l'identique**. L'orchestrateur doit réduire la portée ou changer l'approche technique, et consigner la cause racine dans les apprentissages du projet.
6. **Gardien de la cohérence documentaire (`DOC_CURATION`) :**
   - Consolider régulièrement `workspace/<projet>/docs/ai/.inbox/learnings.jsonl` dans `ARCHITECTURE_MAP.md`, `PITFALLS_AND_FIXES.md`, `BEST_PRACTICES.md` ou `domains/*.md`.
   - À chaque refactoring ou changement d'architecture, **restructurer et nettoyer immédiatement** les fiches impactées : supprimer les règles périmées, fusionner les doublons, vérifier que `neon-doc-lint` passe au vert (zéro lien cassé, zéro dépassement de quota d'octets).
   - Privilégier des règles impératives d'une ou deux lignes plutôt que des paragraphes narratifs : la documentation sert à éviter de se perdre, pas à raconter l'historique.
7. **Économie de tokens :** Produire des plans, handoffs et mises à jour documentaires concis (JSON ou listes à puces factuelles, zéro narration superflue).

### 3.2 Règles pour les Workers (`codex-worker.md` & `AGENTS.md`)
1. **Lecture préalable ciblée des apprentissages projet :** Avant d'éditer le code, lire `docs/ai/INDEX.md` et uniquement les fiches d'apprentissage indiquées pour vos `allowed_paths` afin d'éviter les pièges déjà connus du projet.
2. **Règle « Stop-and-Pivot » (Anti-tunneling) :**
   - Si une commande, un patch ou un test échoue avec la **même erreur 2 fois de suite**, il est **strictement interdit** de relancer la même action une 3e fois.
   - Vous devez : (a) formuler une cause racine différente fondée sur les logs, (b) tenter une stratégie alternative distincte, ou (c) stopper immédiatement et retourner `status: "blocked"` avec le diagnostic exact.
3. **Lecture ciblée, jamais de dump massif :**
   - Utiliser `rg`, `sed -n`, `head`/`tail` pour inspecter uniquement les zones pertinentes du code. Ne pas afficher de fichiers entiers de plusieurs milliers de lignes si seule une fonction est concernée.
4. **Respect absolu du périmètre (`allowed_paths`) :**
   - Ne modifier aucun fichier en dehors des chemins assignés, et ne jamais éditer directement les fichiers consolidés `docs/ai/*.md`. Si un fichier partagé nécessite une modification, le signaler dans `shared_changes_needed`.
5. **Capitalisation obligatoire des apprentissages (`learnings`) :**
   - Chaque fois que vous résolvez un bug non trivial, contournez un piège d'outillage/dépendance ou découvrez un invariant du projet, ajoutez une entrée concise et vérifiée dans le tableau `learnings` de votre JSON de sortie (symptôme, cause racine, règle claire, commande preuve).
6. **Tests ciblés avant remise :**
   - Exécuter uniquement les tests unitaires / typecheck couvrant votre voie. Laisser les tests E2E globaux et la QA navigateur au testeur groupé.
7. **Sortie strictement conforme au schéma (`worker-output-schema.json`) :**
   - Terminer par un JSON valide, court et factuel : fichiers modifiés, commandes exécutées + codes retour, `learnings`, risques connus, prochaines étapes si bloqué.

### 3.3 Règles pour le Testeur (`tester-output-schema.json`)
1. **Zéro confiance déclarative :** Ne jamais valider une fonctionnalité sur la base du résumé d'un worker. Tout `PASS` exige une commande exécutée et vérifiée.
2. **Regroupement intelligent :** Auditer les 3 voies en une seule passe intégrée (build -> typecheck -> tests auto -> vérifications fonctionnelles / navigateur si applicable), en consultant `docs/ai/PITFALLS_AND_FIXES.md` pour vérifier les non-régressions connues.
3. **Rapports de bugs directement exploitables :** Chaque `FAIL` doit contenir : fichier/route concerné, commande de reproduction exacte, résultat attendu vs obtenu, extrait de log ($\le 20$ lignes) et voie responsable (`lane-1`, `lane-2` ou `lane-3`).
4. **Capitalisation QA (`learnings`) :** Remonter systématiquement dans `learnings` tout piège QA récurrent (ex. sélecteurs instables, ordre d'initialisation serveur/BDD, cas limites métier ayant provoqué une régression) afin que les prochains workers l'évitent dès la conception.
5. **Distinction bug code vs bug environnement :** Si le serveur dev ou CDP (`9222`) ne répond pas, remonter `BLOCKED_ENV` après 1 tentative de relance propre, jamais une boucle de 10 retries.

---

## 4. Documentation Interne à Créer et Fournir à l'IA

Il faut distinguer **deux niveaux de documentation** pour éviter toute confusion entre le moteur Neon lui-même et les projets développés dans `workspace/` :

### 4.1 Documentation Système du Framework Neon (racine `docs/`)
Permet à un agent `medium` de maintenir et faire évoluer la plateforme `guomangu/chat` sans dériver :

| Fichier à créer / mettre à jour | Taille max cible | Rôle exact pour l'IA |
| :--- | :--- | :--- |
| `docs/ARCHITECTURE_RUNTIME.md` | $\le 3\,500$ octets | Schéma clair de la FSM, du flux `Superviseur -> Orchestrateur -> Workers (worktrees) -> Intégration -> Testeur -> Curation Doc -> Checkpoint`, et rôle de chaque module `.mjs`. |
| `docs/CONFIG_SPEC.md` | $\le 2\,500$ octets | Spécification de toutes les variables `.env` (type, défaut, min/max, impact, niveau de sensibilité secret/public). |
| `docs/CONTRACTS.md` | $\le 3\,000$ octets | Contrats JSON exacts entre composants : `runtime-config.json`, `state.json`, `events.jsonl`, `learnings.jsonl`, `worker-output-schema.json`, `tester-output-schema.json`. |
| `docs/RUNBOOK_INCIDENTS.md` | $\le 2\,500$ octets | Arbres de décision déterministes pour les 7 pannes fréquentes : `failed_loop_detected`, `failed_no_progress`, conflit git entre lanes, saturation tokens, CDP/BrowserOS figé, lock orphelin, dérive documentaire (`neon-doc-lint` en échec). |
| `docs/AUDIT_INDEX.md` | $\le 1\,500$ octets | Table des matières indexée de `documentation_d_audit_et_de_correction_webV2.md` (35,7 Ko) permettant une lecture par section à la demande. |
| `docs/BENCHMARKS_AND_TESTS.md` | $\le 2\,000$ octets | Liste des scénarios de tests automatisés obligatoires (`test-mcp.mjs`) et métriques cibles (ex. détection boucle en $< 60\text{ s}$, respect cadence 20–30 min à $\pm 60\text{ s}$). |

### 4.2 Documentation d'Apprentissage Auto-Générée par Projet (`workspace/<projet>/docs/ai/`)
Initialisée automatiquement par `bin/neon-project-init` et maintenue en continu par l'orchestrateur à partir des retours des workers, du testeur et de ses propres décisions :

| Fichier projet | Taille max stricte | Producteur / Mainteneur | Rôle exact anti-récidive et anti-dispersion |
| :--- | :--- | :--- | :--- |
| `docs/ai/INDEX.md` | $\le 1\,500$ octets | Orchestrateur uniquement | Table de routage unique (`fichier -> chemins concernés -> résumé 1 ligne`). Empêche tout agent de lire toute la doc à l'aveugle. |
| `docs/ai/ARCHITECTURE_MAP.md` | $\le 3\,500$ octets | Orchestrateur uniquement | Stack, arborescence clé, commandes de build/lint/test vérifiées, contrats d'API/BDD majeurs. Restructuré dès qu'un module bouge. |
| `docs/ai/PITFALLS_AND_FIXES.md` | $\le 4\,000$ octets | Consolidé depuis `.inbox/learnings.jsonl` | Catalogue dédupliqué des erreurs passées (`Symptôme -> Cause racine -> Règle à respecter`) pour ne jamais reproduire les mêmes erreurs. |
| `docs/ai/BEST_PRACTICES.md` | $\le 3\,500$ octets | Consolidé depuis `.inbox/learnings.jsonl` | Bonnes pratiques déduites au fil du projet (patterns validés, pièges de tests, conventions de code et QA propres au projet). |
| `docs/ai/domains/<domaine>.md` | $\le 2\,500$ octets / fichier | Orchestrateur (si nécessaire) | Fiches thématiques créées uniquement quand un sujet devient trop dense pour les fichiers principaux, toujours indexées dans `INDEX.md`. |
| `docs/ai/.inbox/learnings.jsonl` | Vidé à chaque curation | Runtime (auto-alimenté par Workers, Testeur, Orchestrateur, `loop-guard`) | Tampon structuré append-only évitant tout conflit Git entre workers parallèles avant consolidation par l'orchestrateur. |
| `docs/ai/archive/YYYY-MM.md` | Hors contexte actif | Orchestrateur | Historique des règles devenues obsolètes (jamais injecté dans les prompts des agents). |

---

## 5. Feuille de Route d'Implémentation par Vagues (Auto-Amélioration Sûre)

Exécuter ces 6 vagues (Vague 0 à Vague 5) dans l'ordre strict. Ne passer à la vague $N+1$ qu'après validation complète des critères d'acceptation de la vague $N$.

### Vague 0 — Audit du Code Existant & Baseline
- **Actions :**
  1. Lire les fichiers clés du dépôt (`codex-runner.mjs`, `wave-pipeline.mjs`, `index.mjs`, `bin/neon-wait-jobs`, `bin/neon-loop-checkpoint`, `bin/neon-handoff`, `bin/neon-project-init`, `env.sh`, `prompt_orchestrator.md`, `test-mcp.mjs`).
  2. Exécuter `neon-doctor` et `test-mcp.mjs` pour établir une baseline verte.
  3. Produire un court rapport d'écarts (`.neon/audit-gap-report.md`) listant ce qui existe déjà vs ce qui manque.
- **Critère d'acceptation :** Baseline de tests existants exécutée et documentée sur la branche dédiée.

### Vague 1 — Garde-Fous Vitaux (Anti-Boucle + Cadence 20–30 min + `.env` Runtime)
- **Actions :**
  1. Implémenter `server/config-runtime.mjs` et la génération sécurisée de `.neon/runtime-config.json` dans `env.sh` (sans secrets).
  2. Implémenter `server/loop-guard.mjs` (fingerprinting, règle des 3 répétitions, cycle A-B-A-B, watchdog zero-progress) et le brancher dans `codex-runner.mjs`.
  3. Plafonner `bin/neon-wait-jobs` à `NEON_ORCHESTRATOR_INTERVAL_MIN` (20–30 min max) et enrichir `bin/neon-loop-checkpoint` avec un horodatage déterministe (`elapsed_min`, `budget_remaining_min`, `next_orchestrator_due_at`).
  4. Mettre à jour `.env.example` avec les nouveaux paramètres recommandés.
- **Tests obligatoires dans `test-mcp.mjs` :**
  - **Test de non-régression boucle infinie :** simuler un mock worker répétant une action identique 10 fois -> vérifier arrêt automatique à la 3e répétition en $< 5\text{ s}$ avec `status === "failed_loop_detected"`.
  - **Test cycle A-B-A-B :** simuler un cycle alterné -> vérifier détection et kill automatique.
  - **Test cadence orchestrateur :** simuler un worker lent avec `NEON_ORCHESTRATOR_INTERVAL_MIN=0.1` (6 s en test) -> vérifier que `neon-wait-jobs` rend la main à temps avec `orchestrator_tick_due`.
  - **Test non-fuite `.env` :** vérifier qu'aucun `GITHUB_TOKEN` ou `NEON_TESTER_ADMIN_PASSWORD` n'apparaît dans `.neon/runtime-config.json` ni dans les logs.

### Vague 2 — Optimisation `ChatGPT medium` (Tokens, Troncature & Prompts)
- **Actions :**
  1. Implémenter la troncature + archivage automatique des logs longs (`CODEX_MAX_OUTPUT_CHARS=4000`) et le masquage regex des secrets dans `server/process-exec.mjs`.
  2. Ajuster la rotation automatique (`CODEX_AUTO_ROTATE_TOKENS=70000`, `CODEX_LANE_IDLE_MINUTES=45`) et garantir un handoff JSON compact lors de chaque rotation.
  3. Compacter `prompt_orchestrator.md`, mettre à jour `AGENTS.md` et `codex-worker.md` avec les règles de la Section 3 (Stop-and-Pivot, lecture ciblée, zéro remplissage artificiel, capitalisation des apprentissages).
  4. Créer `docs/AUDIT_INDEX.md` pour éviter le chargement complet de `documentation_d_audit_et_de_correction_webV2.md`.
- **Critères d'acceptation :**
  - Test unitaire confirmant qu'une sortie de 50 000 caractères est archivée sur disque et tronquée à $\le 4\,000$ caractères pour le LLM.
  - Taille du prompt orchestrateur réduite d'au moins 40 % sans perte de règles critiques.

### Vague 3 — Modularisation, Isolation `git worktree` et FSM Atomique
- **Actions :**
  1. Extraire les responsabilités hors de `codex-runner.mjs` (cible : aucun fichier serveur $> 450$ lignes).
  2. Implémenter `server/lane-isolation.mjs` (`git worktree` par worker + vérification stricte `allowed_paths` + intégration contrôlée avant QA).
  3. Implémenter `server/state-store.mjs` (FSM atomique `.neon/state.json`, journal `.neon/events.jsonl`, détection de jobs `STALE` via heartbeat/TTL).
  4. Ajouter `bin/neon-supervisor` (boucle autonome pilotée par horloge) et `bin/neon-status` (tableau de bord CLI en 15 lignes).
- **Tests obligatoires dans `test-mcp.mjs` :**
  - 3 workers simulés modifiant simultanément des fichiers dans 3 worktrees -> merge propre sans conflit.
  - 1 worker tentant de modifier un fichier hors `allowed_paths` -> rejet déterministe.
  - Reprise après crash simulé : relecture de `.neon/state.json` sans corruption ni double exécution.

### Vague 4 — Mémoire d'Apprentissage `workspace/<projet>/` & Gouvernance Documentaire (`doc-gardener`)
- **Actions :**
  1. Mettre à jour `bin/neon-project-init` pour générer automatiquement l'arborescence `workspace/<projet>/docs/ai/` (`INDEX.md`, `ARCHITECTURE_MAP.md`, `PITFALLS_AND_FIXES.md`, `BEST_PRACTICES.md`, `.inbox/learnings.jsonl`).
  2. Enrichir `worker-output-schema.json` et `tester-output-schema.json` avec le champ structuré `learnings`, et brancher la collecte automatique dans `wave-pipeline.mjs` (y compris sur incident `loop-guard`).
  3. Implémenter `server/doc-gardener.mjs` et le CLI `bin/neon-doc-lint` :
     - Vérification des plafonds de taille (`NEON_DOC_MAX_BYTES`, `NEON_DOC_INDEX_MAX_BYTES`).
     - Détection de chemins de code cités devenus inexistants (documentation obsolète).
     - Détection de fichiers orphelins absents de `INDEX.md` et de fuites de secrets.
     - Sélection automatique des micro-fiches correspondant aux `allowed_paths` lors de la préparation d'un mandat worker.
  4. Intégrer l'état FSM `DOC_CURATION` dans `wave-pipeline.mjs` et `prompt_orchestrator.md` pour que l'orchestrateur consolide, déduplique et restructure automatiquement la documentation projet dès que nécessaire.
- **Tests obligatoires dans `test-mcp.mjs` :**
  - **Test collecte parallèle sans conflit :** 3 workers + 1 testeur émettent des `learnings` simultanément -> tous sont agrégés proprement dans `.inbox/learnings.jsonl` sans aucun conflit Git.
  - **Test détection de doc périmée / trop longue (`neon-doc-lint`) :** simuler un fichier `docs/ai/PITFALLS_AND_FIXES.md` dépassant 4 000 octets et citant un chemin supprimé `src/old/deleted.ts` -> vérifier que `doc-gardener` lève `DOC_CURATION_REQUIRED` avec le diagnostic exact.
  - **Test injection sélective :** vérifier qu'un worker sur `src/auth/**` reçoit `INDEX.md` et la fiche `domains/auth.md`, sans recevoir les fiches d'autres domaines hors périmètre.

### Vague 5 — QA Evidence-First, Plafond de Fix & Documentation Système Finale
- **Actions :**
  1. Mettre à jour `tester-output-schema.json` et `wave-pipeline.mjs` pour imposer les preuves mécaniques (`command_executed`, `exit_code`, `evidence_excerpt`) et `NEON_MAX_FIX_ROUNDS_PER_WAVE=2`.
  2. Ajouter le mode `neon-doctor --preflight` (ports, zombies, git, disque, config runtime, santé `neon-doc-lint`).
  3. Rédiger les fichiers système `docs/ARCHITECTURE_RUNTIME.md`, `docs/CONFIG_SPEC.md`, `docs/CONTRACTS.md`, `docs/RUNBOOK_INCIDENTS.md` et `docs/BENCHMARKS_AND_TESTS.md`.
  4. Lancer une simulation complète bout-en-bout (2 vagues simulées + 1 injection de panne boucle + 1 tick orchestrateur forcé + 1 cycle complet `learnings -> DOC_CURATION -> neon-doc-lint`).
- **Critères d'acceptation finaux (Definition of Done) :**
  - 100 % des tests `test-mcp.mjs` (anciens + nouveaux tests de régression/chaos/doc-gardener) au vert.
  - Aucune boucle répétitive ne peut survivre au-delà de 3 occurrences ou 8 minutes sans progrès.
  - L'orchestrateur est garanti d'être invoqué dans la fenêtre `.env` (`20–30 min`) par horloge déterministe, indépendamment de la mémoire du LLM.
  - Chaque projet dans `workspace/` dispose d'une mémoire d'apprentissage vivante, structurée, bornée en taille et automatiquement restructurée par l'orchestrateur (`neon-doc-lint` vert).
  - `neon-doctor --preflight` et `neon-status` fonctionnent sans erreur.
