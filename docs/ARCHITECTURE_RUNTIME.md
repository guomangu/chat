# Architecture runtime Neon

## Flux

`neon-daemon → admission partagée + qualification isolée → Codex orchestrateur (lecture seule) → pré-vol → worktrees workers → intégration → QA indépendante → checkpoint/handoff`.
`neon-daemon` est un contrôleur en premier plan : il réveille l'orchestrateur, applique budget/cadence, sérialise la session et reprend après redémarrage. `neon-supervisor` et `neon-wait-jobs` restent des outils de diagnostic/attente et ne réveillent aucun hôte. Aucun service n'est démarré ni activé par l'installation. La reprise après panne machine nécessite un gestionnaire de processus explicite (exemple systemd dans `ops/`).

Une session est liée à un seul projet par racine de framework et à un hash de `AUTONOMY_CHARTER.json`. Un verrou de session empêche deux contrôleurs; un verrou séparé sérialise les pipelines. Chaque job d'écriture exige une whitelist `allowed_paths` non vide incluse dans les racines littérales `in_scope` et disjointe de `out_of_scope`. Le pipeline vérifie que la durée maximale worker + QA tient avant la réserve de clôture et réduit les reprises pour rester dans le budget. À l'échéance, aucun nouveau pipeline ou worker ne démarre; seuls les jobs actifs se terminent, et le pipeline peut lancer son testeur de clôture sans travailleurs de correction. Les jobs encore actifs à la fin du délai sont interrompus avec leur PID. Une charte modifiée bloque immédiatement la session et coupe les jobs actifs.

Les processus enfant enregistrent une identité Linux fondée sur le boot ID et le compteur de démarrage du PID; le contrôleur ne tue un PID persistant que si cette identité concorde. Un PID réutilisé ou non vérifiable bloque la session et reste visible comme job orphelin au lieu de risquer un signal à un processus étranger.

## Modules

- `config-runtime.mjs` : projection bornée et non sensible des réglages actifs.
- `loop-guard.mjs` : empreintes, répétitions/cycles, watchdog sans progrès.
- `process-exec.mjs` : filtrage des secrets, aperçu, archive tail-truncated à taille plafonnée et arrêt de groupe.
- `lane-isolation.mjs` : worktrees par lane, propriété des chemins, commits de voie et fusion d'intégration après QA.
- `state-store.mjs` / `runtime-lock.mjs` : transitions FSM, heartbeat et mises à jour lecture-modification-écriture sous verrou interprocessus; l'état limite les jobs archivés et tourne les événements JSONL.
- `doc-gardener.mjs` : inbox, lint et sélection ciblée de mémoire projet.
- `preflight.mjs` / `project-profile.mjs` : routine partagée d'admission, scan strict des manifestes/outils, mesure d'espace projet/framework/tmp, capacité CPU selon les cgroups imbriqués (la mémoire est affichée à titre informatif), validation des profils Codex et endpoint BrowserOS, puis qualification obligatoire des commandes de charte par Bubblewrap dans une copie jetable sans réseau.
- `codex-runner.mjs` : façade publique; `runner-config`, `runner-utils` et `runner-rollout` portent la configuration et les fonctions pures.
- `runner-foundation`, `runner-runtime`, `runner-tools`, `runner-batches`, `runner-scopes`, `runner-process`, `runner-events` et `runner-jobs` : couches héritées, toutes limitées à 450 lignes.
- `wave-pipeline.mjs` : worktrees, intégration, QA evidence-first, corrections bornées et déclenchement de curation.
- `bin/neon-daemon` : boucle de réveil durable, timeout de l'orchestrateur, reprise de session, drainage, logs redigés et handoff final.

L'état machine, la configuration, les locks, les journaux et les handoffs sont conservés dans `.neon/` à la racine du framework. Le sandbox Codex n'accède pas à `.neon/` ni au dossier du framework; le daemon injecte un checkpoint nettoyé. Les sessions sont globales à cette installation; ne pas lancer deux projets simultanément. Les apprentissages appartiennent au dépôt projet, sont des affirmations non fiables jusqu'à vérification indépendante et ne sont consolidés qu'après curation.

Le daemon sélectionne le profil Codex `neon-readonly`; les workers sélectionnent `neon-worker`, qui refuse la lecture des fichiers secrets connus, limite les writes au worktree et filtre le réseau commande à une allowlist de registries/source via proxy. Les profils refusent `.neon/`, `.codex/`, `.env*`, credentials connus, clés privées, fichiers `.npmrc`/`.pypirc`. Les MCP externes, les surfaces Browser/Apps et la recherche Web hébergée sont désactivés pour les sessions autonomes; seul le serveur `codex-worker` est accessible à l'orchestrateur. Les commandes de push, publication, fusion de PR, déploiement et changements de production sont non contournables. Les sources publiques nécessaires se consultent via les commandes permises par le proxy, avec des requêtes génériques sans code ni donnée privée.

L'admission compare l'URL BrowserOS du profil avec l'endpoint loopback autorisé. Le hook navigateur attache un `tab_id` créé à chaque job et vérifie l'URL active de l'onglet avant/après les appels de page. Les outils de clic, scripts et formulaires restent absents. Les requêtes secondaires initiées par le site ne sont pas filtrées par Neon; un opérateur doit isoler le processus BrowserOS par utilisateur ou conteneur pour obtenir un blocage système des sorties réseau.

La qualification est enregistrée dans `.neon/qualifications/` et liée au HEAD et au hash de charte. Elle exécute les commandes dans une copie temporaire filtrée et un namespace réseau vide; seules les commandes dont le code est nul et dont la sortie comprend les identifiants revus passent. Les rapports sont privés et limités en nombre/taille. `neon-project-init --isolated-to` offre un parcours de préparation non destructif pour sources non Git ou sales.

Le daemon distingue les erreurs transitoires des cas d'intervention : les premières utilisent un backoff exponentiel; les secondes marquent la session bloquée et quittent au code 78. Le modèle systemd ne plafonne pas le nombre de relances, mais empêche la relance automatique du code 78. Les journaux de jobs, événements et entrées d'état ont des plafonds distincts.
