# Neon Codex Luna Portable

Base de développement portable et réutilisable pour les projets placés dans `workspace/`. L’orchestration, la conception, les tests et les workers utilisent tous **ChatGPT/Codex `gpt-6-luna` avec un raisonnement `medium`**.

## Organisation des rôles

- **Architecte-concepteur (ChatGPT Luna moyen)** : échange avec l’utilisateur, étudie le projet et les références GitHub pertinentes, conçoit les grandes vagues, anticipe l’intégration des fonctionnalités à venir et maintient la cohérence des contrats et de l’architecture.
- **Testeur-coordinateur (un ChatGPT Luna moyen)** : transforme chaque méga-vague de l’architecte en trois grands objectifs worker indépendants (quatre si la capacité est configurée et disponible), coordonne les workers, contrôle leur boucle fermée, audite ensemble les livrables et organise les reprises.
- **Workers (trois par défaut; jusqu’à quatre selon la configuration)** : réalisent concrètement et intégralement leurs objectifs, dans des voies aux chemins disjoints, puis rendent compte au testeur.

Les rôles sont distincts. L’architecte termine l’audit et la conception, puis définit des tâches disjointes adaptées à la capacité et à l’autorisation disponibles. Le testeur vérifie les résultats et pilote au plus deux reprises. Les workers rendent compte au testeur. Une vague saine terminée tôt est validée sans attente artificielle. L’installation ne lance pas de travaux en arrière-plan.

## Conduite d’une session de six heures

L’architecte utilise le budget configuré de façon autonome. Chaque tâche précise ses chemins autorisés, ses critères mesurables et ses commandes de vérification. Après l’audit groupé, l’architecte choisit la priorité utile suivante. Chaque worker reçoit un objectif complet et indépendant.

Le fichier `.env` local règle le budget de session (`NEON_DEV_HOURS=6`) et les limites opérationnelles. `neon-wait-jobs` rend la main au tick; `neon-supervisor --watch` attend l’échéance puis retourne le code 10 et les détails à l’hôte, qui reprend l’orchestration. Aucune tâche artificielle ne doit être créée pour atteindre une durée cible.

La demande explicite de l’utilisateur reste prioritaire. Pour la suite, l’orchestrateur applique Pareto afin de sélectionner les améliorations au meilleur rapport valeur/coût, et peut étudier les fonctionnalités éprouvées dans les projets concurrents et sur GitHub. Il les adapte soigneusement à l’architecture et aux conventions du projet pour qu’elles s’intègrent naturellement. Voir [culture_et_protocole_copier_et_faire_mieux.md](./culture_et_protocole_copier_et_faire_mieux.md) pour les critères de recherche et d’intégration.

## Démarrage

```bash
./install.sh
```

L’installation configure un `CODEX_HOME` isolé, installe Codex CLI dans `runtime/`, synchronise le modèle et le raisonnement depuis `.env`, configure le serveur MCP `codex-worker` dans `codex-home/config.toml` et expose les commandes `neon-*` dans `~/.local/bin/`.

La connexion OAuth ChatGPT peut être importée depuis `~/.codex` lorsqu’elle existe. Sinon :

```bash
./install.sh --login
```

Vérification locale :

```bash
neon-doctor --quick
neon-doctor --preflight=workspace/mon-projet
neon-supervisor --watch
```

Pour le protocole de travail et le prompt de démarrage, lire [prompt_orchestrator.md](./prompt_orchestrator.md). La référence système est dans [docs/](./docs/); les variables sont documentées dans [.env.example](./.env.example).

## Projets dans `workspace/`

`workspace/` est un emplacement local de travail : son contenu est entièrement ignoré par le Git de cette base. Déposer ou cloner un projet dans un sous-dossier, puis s’assurer qu’il possède son propre dépôt Git avant de confier des changements aux workers. Un fichier `.gitkeep` conserve le dossier vide dans les clones.

```bash
neon-project-init workspace/mon-projet --name "Mon projet"
```

Les règles de développement propres à un projet restent dans ce projet et sont lues au démarrage. Aucun langage, framework, format de build ou suite de tests n’est imposé par cette base.

## Outils

- `neon-project-init` : prépare un projet isolé avec Git, plan et audit initial.
- `neon-github-harvester` : recueille les métadonnées publiques de dépôts de référence.
- `neon-loop-checkpoint` : résume l’état Git, le plan et les voies de travail.
- `neon-wait-jobs` : attend la fin d’un groupe de travaux.
- `neon-prod-verify` : vérifie les critères de livraison disponibles pour un projet.
- `neon-handoff` : prépare une passation et un prompt à reprendre dans une nouvelle conversation ChatGPT.
- `neon-supervisor` / `neon-status` : suivent le tick déterministe et affichent l’état synthétique.
- `neon-doc-lint` : audite les notes d’apprentissage d’un projet sans les modifier.
- `neon-project-init` : crée les notes manquantes sous `docs/ai/`; seul l’orchestrateur consolide les fichiers Markdown.
- `neon-codex` : lance Codex CLI avec le `CODEX_HOME` portable.

## Configuration centrale

`.env.example` est le modèle versionné. `.env`, les identifiants OAuth, les caches, les installations locales et les données de travail ne sont pas publiés. Le modèle et l’effort par défaut sont `gpt-6-luna` et `medium`.

## Développement de cette base

Le serveur MCP se trouve dans `plugins/codex-executor/`. Il est intégré au dépôt comme code source ordinaire pour que le clone de cette base contienne toute l’infrastructure nécessaire. Les données générées du serveur restent ignorées.
