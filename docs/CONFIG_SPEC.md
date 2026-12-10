# Configuration opérationnelle

Valeurs par défaut du profil Luna medium; bornes appliquées par `config-runtime.mjs`. `.neon/runtime-config.json` contient uniquement les clés ci-dessous, jamais les secrets.

| Variable | Défaut | Bornes | Sensibilité / effet |
| --- | ---: | ---: | --- |
| `NEON_DEV_HOURS` | 6 | 0.25–168 | Public; budget session |
| `NEON_ORCHESTRATOR_INTERVAL_MIN` | 20 | 0.1–30 | Public; tick demandé |
| `NEON_ORCHESTRATOR_MAX_INTERVAL_MIN` | 30 | 1–60 | Public; plafond absolu |
| `NEON_ORCHESTRATOR_RUN_TIMEOUT_SEC` | 3600 | 60–7200 | Public; durée murale max d'un tour Codex orchestrateur |
| `NEON_ORCHESTRATOR_RETRY_BASE_SEC` / `NEON_ORCHESTRATOR_RETRY_MAX_SEC` | 30/300 | 5–3600 / 5–7200 | Public; reprise bornée avec backoff après une erreur transitoire |
| `NEON_SESSION_FINALIZE_RESERVE_SEC` | 300 | 60–3600 | Public; réserve finale, aucun nouveau wave-start après sa fenêtre sûre |
| `NEON_SESSION_LOG_MAX_BYTES` | 500000000 | 10 MB–10 GB | Public; plafond cumulatif conservé des sorties JSONL du daemon par projet, tous les runs/sessions confondus |
| `NEON_JOB_LOG_MAX_BYTES` | 500000000 | 10 MB–10 GB | Public; plafond cumulatif des archives `.neon/logs/`, fichiers tronqués à 50 Mo maximum |
| `NEON_EVENT_LOG_MAX_BYTES` | 50000000 | 1 MB–2 GB | Public; taille qui déclenche la rotation de `events.jsonl`; cinq archives conservées |
| `NEON_STATE_MAX_JOBS` | 500 | 100–5000 | Public; nombre maximal de jobs gardés dans `state.json`, sans évincer les jobs actifs |
| `NEON_HEARTBEAT_SEC` | 60 | 5–600 | Public; lease job |
| `NEON_JOB_LEASE_TTL_SEC` | 180 | 30–3600 | Public; détection de job stale |
| `NEON_WORKER_TIMEOUT_SEC` | 1200 | 15–1500 | Public; arrêt job |
| `CODEX_DEFAULT_MAX_COMMANDS` | 100 | 5–120 | Public; plafond shell |
| `CODEX_MAX_REPEAT_ACTIONS` | 3 | 2–5 | Public; disjoncteur |
| `CODEX_MAX_NO_PROGRESS_SEC` | 480 | 30–3600 | Public; watchdog |
| `CODEX_PROGRESS_CHECK_INTERVAL_SEC` | 300 | 5–3600 | Public; contrôle |
| `CODEX_AUTO_ROTATE_TOKENS` | 70000 | 32000–185000 | Public; contexte |
| `CODEX_LANE_IDLE_MINUTES` | 45 | 5–240 | Public; cache |
| `CODEX_MAX_OUTPUT_CHARS` | 4000 | 500–20000 | Public; sortie LLM |
| `CODEX_MAX_CONCURRENCY` | 4 | 1–4 | Public; plafond workers avant réduction selon la capacité CPU de l'hôte |
| `NEON_MIN_WORKERS_PER_WAVE` | 1 | 1–4 | Public; minimum de workers requis; la vague est refusée si la capacité CPU/configuration ne le permet pas |
| `NEON_BROWSEROS_START_TIMEOUT_SEC` | 45 | 5–180 | Public; attente de l'endpoint MCP après lancement demandé |
| `NEON_BROWSEROS_MCP_URL` / `NEON_BROWSEROS_LAUNCH_BIN` | vide / vide | endpoint loopback / chemin absolu | Copier l'URL affichée dans BrowserOS; lancement facultatif de l'application si la charte le requiert |
| `NEON_WORKER_ENV_ALLOWLIST` | vide | noms de variables exacts | Public; variables non sensibles à transmettre explicitement; les motifs de secrets restent interdits |
| `NEON_MAX_FIX_ROUNDS_PER_WAVE` | 2 | 0–5 | Public; boucle QA |
| `NEON_TARGET_WAVE_SIZE_MIN/MAX` | 20/30 | 1–120 | Public; dimensionnement indicatif |
| `NEON_DOC_MAX_BYTES` / `NEON_DOC_INDEX_MAX_BYTES` | 4000/1500 | bornées | Public; linter projet |
| `NEON_DOC_CURATION_EVERY_WAVES` | 2 | 1–20 | Public; curation |
| `GITHUB_TOKEN`, `*_PASSWORD`, `*_SECRET`, `*_KEY`, `*_TOKEN`, `*_URL`, `*_URI`, `*_EMAIL` | — | — | Sensible; exclus de la projection et filtrés des workers |

Le `.env` local peut remplacer les valeurs par défaut; les bornes restent imposées. Le défaut `NEON_DEV_HOURS=6` a une borne maximale de 168 h. Le daemon reste au premier plan et n'est jamais activé par l'installation. Il lie l'état de session à un seul projet par installation, puis crée un handoff à l'échéance ou lorsqu'il ne reste pas assez de temps pour une vague + QA + réserve de clôture.

`NEON_TESTER_ADMIN_*` est transmis uniquement au rôle testeur. Le reste de l'environnement worker est construit par liste positive; `NEON_WORKER_ENV_ALLOWLIST` ne doit contenir que des paramètres non secrets. Les valeurs correspondant à des noms sensibles sont toujours retirées. Les jobs d'écriture sans `allowed_paths` sont refusés. `danger-full-access` est refusé pour tous les rôles d'une session autonome.

Le pré-vol vérifie l'espace libre du système de fichiers de la racine projet, de `/tmp` et de la racine du framework (minimum 1 Gio pour chaque volume contrôlé). Les archives de qualifications sont conservées sous `.neon/qualifications/` avec limites fixes de 100 rapports et 50 Mo par projet. Le daemon les crée avant le premier processus Codex.

## Profils de permissions Codex

`neon-daemon` et le runner valident les règles effectives exigées : lecture seule de l'orchestrateur, écriture limitée au workspace pour les workers, refus des chemins sensibles connus, proxy réseau actif et domaines explicites. Une simple présence des noms de profils ne suffit pas; les paramètres legacy ou les sections de permissions non reconnues bloquent le démarrage.

`install.sh` configure `neon-readonly` et `neon-worker` et exige Codex CLI 0.138.0 ou ultérieur. Ne pas ajouter en parallèle `sandbox_mode` ou `[sandbox_workspace_write]`: ces réglages historiques désactivent la sélection des profils. Le profil worker peut écrire dans le worktree et son cache temporaire isolé; il ne peut pas lire `.neon/`, `.codex/`, `.env*`, les credential files connus, les clés privées ou les configurations de registry qui peuvent contenir un jeton. L'orchestrateur ne peut que lire le projet via `neon-readonly`.

En session autonome, le daemon et les jobs ajoutent l'override Codex `web_search="disabled"`. La recherche Web hébergée est ainsi désactivée; l'accès réseau en ligne de commande reste borné par le proxy et ses hôtes autorisés.

Le proxy des commandes worker n'autorise que des registries/sources configurés (npm, PyPI, crates.io, Go, Maven/Gradle, NuGet, RubyGems, GitHub source et localhost QA). Un projet avec un registry privé doit ajouter explicitement son domaine aux `[permissions.neon-worker.network.domains]` du `CODEX_HOME` isolé, sans désactiver le proxy. Le pré-vol inspecte les manifestes et commandes de vérification, vérifie les outils sur le `PATH` hérité ou dans le projet, puis réduit la concurrence selon les cgroups CPU imbriqués et la configuration. La mémoire détectée reste disponible pour le diagnostic, sans servir de plafond par worker. Un manifeste Compose demande aussi un contrôle du moteur et de ses permissions; les caches et données XDG des workers sont privés par vague. Avant la session, toutes les commandes de `verification_commands` sont exécutées dans une copie temporaire filtrée par `neon-doctor --qualify` et par le daemon; `bubblewrap` (bwrap) et la création d'un namespace réseau sans accès doivent être disponibles. L'environnement n'a ni secrets connus ni variables arbitraires de l'appelant, et le rapport privé inclut le HEAD, le hash de charte, les codes, les identifiants de test attendus et les extraits redigés.

BrowserOS Neo est filtré vers le rôle testeur seulement lorsque son usage est requis. `NEON_BROWSEROS_MCP_URL` doit être une URL HTTP(S) loopback et identique à l'endpoint de la configuration MCP portable; le pré-vol ne se contente pas de sonder une URL distincte. Les lectures BrowserOS exigent l'onglet du job et une page active sur l'origine locale exacte. Cette garde n'isole pas le trafic réseau émis par le navigateur ou la page; pour l'isoler, utiliser un compte ou conteneur OS dédié avec sorties filtrées. Les Apps et autres MCP restent désactivés dans les profils autonomes. Les permission profiles sont une fonctionnalité Codex en évolution; après une mise à jour CLI, revoir le profil effectif et ses règles avant d'exploiter l'autonomie.
