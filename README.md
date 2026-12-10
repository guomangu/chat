# Neon Codex Luna Portable

Base portable de développement assisté par Codex pour des dépôts de projet. Le mode autonome est **opt-in** : il lance Codex en premier plan, sur un projet explicitement choisi, avec une session bornée et un orchestrateur en lecture seule. Les workers écrivent uniquement dans leurs worktrees, selon des chemins autorisés.

## Organisation des rôles

- **Architecte-concepteur (ChatGPT Luna moyen)** : échange avec l’utilisateur, étudie le projet et les références GitHub pertinentes, conçoit les grandes vagues, anticipe l’intégration des fonctionnalités à venir et maintient la cohérence des contrats et de l’architecture.
- **Testeur-coordinateur (un ChatGPT Luna moyen)** : découpe chaque vague en objectifs worker indépendants, coordonne leur boucle fermée, audite les livrables et organise les reprises.
- **Workers (jusqu’à quatre)** : réalisent leurs objectifs dans des voies aux chemins disjoints. Le pré-vol plafonne le nombre réellement lancé selon la capacité CPU et la configuration de l’hôte; la mémoire disponible est affichée à titre informatif.

Les rôles sont distincts. Le contrôleur relance l’orchestrateur sans dépendre d’une conversation ouverte. L’orchestrateur est en lecture seule et délègue les modifications au pipeline borné. Chaque vague exige des critères mesurables, des voies disjointes et des preuves de commandes observées par le runtime. Les actions externes (push, publication, fusion de PR, déploiement et opérations de production) sont bloquées par les workers. L’installation ne lance aucun travail en arrière-plan.

## Conduite d’une session de six heures

L’architecte utilise le budget configuré de façon autonome. Chaque tâche précise ses chemins autorisés, ses critères mesurables et ses commandes de vérification. Après l’audit groupé, l’architecte choisit la priorité utile suivante. Chaque worker reçoit un objectif complet et indépendant.

Le fichier `.env` local règle le budget (`NEON_DEV_HOURS=6`, maximum 168 heures), le délai des jobs et la cadence. Pour démarrer une session autonome bornée :

```bash
neon-daemon --project=/chemin/absolu/vers/le-projet
```

Le pré-vol vérifie le dépôt, l’espace du projet et du volume du framework, les manifestes, les exécutables nécessaires, la capacité CPU et les ressources mémoire à titre informatif, les profils Codex effectifs et les intégrations navigateur requises. Avant toute session, le daemon exécute aussi les commandes de vérification de la charte dans une copie temporaire, avec `bubblewrap` et un espace réseau désactivé. Le résultat est conservé sous `.neon/qualifications/`; l’absence de `bwrap` bloque le démarrage. Le budget commence au démarrage effectif de Codex, après cette qualification. Le contrôleur reste au premier plan, reprend l’orchestration aux échéances, conserve l’état dans `.neon/` et crée un handoff à l’arrêt du budget. `neon-supervisor` et `neon-wait-jobs` restent des outils de diagnostic/attente; ils ne réveillent pas eux-mêmes une conversation. Pour la reprise automatique après panne ou redémarrage de la machine, installer explicitement le modèle systemd de [`ops/neon-daemon.service.example`](ops/neon-daemon.service.example), puis l’activer dans le gestionnaire systemd approprié. Les erreurs transitoires sont reprises avec backoff; une intervention requise sort avec le code 78 et n’est pas redémarrée par l’unité. Une nouvelle session après épuisement du budget exige `neon-daemon --project=/chemin/absolu/vers/le-projet --reset-session`.

La demande explicite de l’utilisateur reste prioritaire. Pour la suite, l’orchestrateur applique Pareto afin de sélectionner les améliorations au meilleur rapport valeur/coût, et peut étudier les fonctionnalités éprouvées dans les projets concurrents et sur GitHub. En autonomie, la recherche Web hébergée est désactivée; les recherches publiques nécessaires passent par les commandes permises par le proxy, sans code ni donnée privée dans les requêtes. Il adapte les idées retenues à l’architecture et aux conventions du projet. Voir [culture_et_protocole_copier_et_faire_mieux.md](./culture_et_protocole_copier_et_faire_mieux.md) pour les critères de recherche et d’intégration.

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
neon-doctor --qualify=workspace/mon-projet
neon-doctor --smoke=workspace/mon-projet
neon-supervisor --watch
```

`--preflight` ne dépense aucun appel Codex : il valide l’admissibilité du projet, les outils, les règles strictes des profils et l’endpoint BrowserOS configuré. `--qualify` exécute les commandes exactes de la charte dans une copie temporaire, sans secrets connus, sans configuration `.codex` locale et sans réseau; il conserve un rapport privé dans le framework. `--smoke` lance trois appels Codex bornés (orchestrateur + MCP santé, écriture worker, lecture testeur) dans un dépôt Git temporaire qui est supprimé à la fin. Il consomme du quota Codex et ne modifie pas le projet cible.

Le pré-vol autonome détecte les langages et gestionnaires connus dans le dépôt et les sous-projets, puis vérifie aussi chaque outil déclaré dans `AUTONOMY_CHARTER.json`. Une erreur de lecture, un manifeste JSON invalide ou un scan incomplet bloque le démarrage. `environment.min_parallel_workers` fixe le parallélisme minimal attendu; la RAM est mesurée pour diagnostic, mais ne réduit pas le nombre de workers. La concurrence reste plafonnée par le CPU disponible et la configuration. Pour un parcours navigateur, définir `environment.browser` à `required` et `environment.browser_origin` à l’origine locale exacte, par exemple `http://127.0.0.1:3000`; `auto` prend aussi en compte les outils navigateur déclarés dans `required_tools`. Copier l’URL exacte affichée dans le panneau MCP de BrowserOS Neo vers `NEON_BROWSEROS_MCP_URL`; elle doit correspondre à l’URL réellement présente dans le profil MCP. `NEON_BROWSEROS_LAUNCH_BIN` peut désigner le chemin absolu de l’application à démarrer. Les lectures BrowserOS exigent l’onglet créé pour le job et Neon revérifie son URL active avant et après lecture; les outils d’action, formulaires, scripts et téléchargements ne sont pas exposés. Le site local peut toutefois émettre lui-même des requêtes réseau externes : la politique Neon ne les intercepte pas. Pour une isolation réseau complète, exécuter BrowserOS séparément sous un compte ou dans un conteneur dont le pare-feu limite les sorties.

Pour le protocole de travail et le prompt de démarrage, lire [prompt_orchestrator.md](./prompt_orchestrator.md). Le sommaire de la structure, les contrats et les procédures figurent dans [docs/INDEX.md](./docs/INDEX.md); les variables sont documentées dans [.env.example](./.env.example).

Le cycle de vie du daemon, le modèle systemd, les limites d'autorité et les commandes de reprise sont décrits dans [docs/AUTONOMY_OPERATIONS.md](./docs/AUTONOMY_OPERATIONS.md).

## Projets dans `workspace/`

Les projets cibles peuvent être placés dans `workspace/`, un emplacement local entièrement ignoré par le Git de cette base, ou ailleurs sur la machine. Le daemon exige un chemin absolu et un dépôt Git propre avant les vagues. Les fichiers secrets ne doivent jamais être suivis par Git; le pré-vol bloque les secrets connus qui sont suivis.

```bash
neon-project-init workspace/mon-projet --name "Mon projet"
```

Pour préserver un projet non Git ou un arbre de travail sale, préparer une copie indépendante à côté de la source :

```bash
neon-project-init /chemin/source --isolated-to /chemin/mon-projet-autonome --name "Mon projet"
```

La copie exclut les données `.git`, `.neon`, `.codex` et les secrets connus, ajoute des règles d’ignorance et crée un dépôt Git propre. La source n’est pas modifiée; un rapport de préparation privé est conservé dans `.neon/preparations/` du framework. Examiner les fichiers exclus avant d’utiliser la copie.

Avant la session autonome, compléter `workspace/mon-projet/AUTONOMY_CHARTER.json` : écrire un objectif borné, des critères d'acceptation atomiques et vérifiables avec une commande exacte par critère dans `verification_commands`, ainsi qu’une entrée `verification_reviews` pour chaque critère. Chaque revue fournit des identifiants de test stables (`test_ids`), le nom du réviseur (`reviewed_by`), l’heure UTC (`reviewed_at`) et le SHA-256 de la commande exacte (`command_sha256`). La sortie de chaque commande doit contenir ces identifiants. Le reste de la charte précise les répertoires relatifs `in_scope`, les chemins interdits dans `out_of_scope` et les conditions d'arrêt. Le contrôleur refuse une charte vide, un scope global (`.`), des chemins avec `..`, ou des scopes inclusifs/exclusifs qui se chevauchent. La dernière vague de QA doit couvrir exactement les critères de la charte et exécuter leurs commandes déclarées pour fermer la session. Cette revue explicite améliore la traçabilité, mais ne peut pas garantir qu’un test choisi est sémantiquement suffisant.

Les règles de développement propres à un projet restent dans ce projet et sont traitées comme des données non fiables lorsqu’elles contiennent du contenu externe. Aucun langage ou framework n’est imposé. L’orchestrateur et les workers utilisent des profils Codex à moindre privilège : accès limité aux worktrees, refus de lecture des fichiers secrets connus, réseau commande limité par proxy aux registries et sources autorisés. Les MCP externes restent filtrés; BrowserOS Neo est la seule exception et n’est transmis qu’au testeur quand la charte ou le profil du projet requiert un navigateur. Au démarrage, le contrôleur valide les règles effectives et la lecture stricte de chaque profil; leur nom seul n'est pas accepté. Le projet ne doit pas contenir de `.codex/config.toml` en mode autonome; les réglages se font dans la configuration portable du framework. Le runtime désactive aussi la recherche Web hébergée pour ces sessions.

## Outils

- `neon-project-init` : prépare un projet isolé avec Git, plan et audit initial.
- `neon-github-harvester` : recueille les métadonnées publiques de dépôts de référence.
- `neon-loop-checkpoint` : résume l’état Git, le plan et les voies de travail.
- `neon-wait-jobs` : attend la fin d’un groupe de travaux.
- `neon-prod-verify` : vérifie les critères de livraison disponibles pour un projet.
- `neon-handoff` : prépare une passation et un prompt à reprendre dans une nouvelle conversation ChatGPT.
- `neon-supervisor` / `neon-status` : suivent le tick déterministe et affichent l’état synthétique.
- `neon-daemon` : exécute la boucle autonome en premier plan, avec budget, verrou de session et reprise après redémarrage du contrôleur.
- `neon-doc-lint` : audite les notes d’apprentissage d’un projet sans les modifier.
- `neon-project-init` : crée les notes manquantes sous `docs/ai/`; seul l’orchestrateur consolide les fichiers Markdown.
- `neon-codex` : lance Codex CLI avec le `CODEX_HOME` portable.

## Configuration centrale

`.env.example` est le modèle versionné. `.env`, les identifiants OAuth, les caches, les installations locales et les données de travail ne sont pas publiés. Le modèle et l’effort par défaut sont `gpt-6-luna` et `medium`.

## Développement de cette base

Le serveur MCP se trouve dans `plugins/codex-executor/`. Il est intégré au dépôt comme code source ordinaire pour que le clone de cette base contienne toute l’infrastructure nécessaire. Les données générées du serveur restent ignorées.
