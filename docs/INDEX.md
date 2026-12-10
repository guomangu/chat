# Sommaire de la structure de développement Neon

Ce fichier est l'entrée principale dans la structure du dépôt, le cycle autonome, les contrats et les procédures. `README.md` donne le démarrage rapide; ce sommaire renvoie à la documentation normative.

## Structure du dépôt

| Chemin | Rôle |
| --- | --- |
| `install.sh`, `env.sh`, `.env.example` | Installation portable, environnement et paramètres versionnés. Les secrets et réglages locaux restent dans `.env`. |
| `bin/` | CLI `neon-*`, installation/préparation de projet, daemon, diagnostic, GitHub harvester et outils opératoires. |
| `plugins/codex-executor/server/` | Serveur MCP, règles runtime, admission/qualification, isolation des lanes, exécution de jobs, QA, état et contrôles de sécurité. |
| `plugins/codex-executor/prompts/` | Prompts d'orchestrateur, worker et testeur, plus leurs schémas JSON. |
| `plugins/codex-executor/rules/AGENTS.md` | Instructions opérationnelles des rôles et règles de sécurité. |
| `plugins/codex-executor/skills/` | Skill embarquée pour le rôle orchestrateur. |
| `ops/neon-daemon.service.example` | Modèle systemd utilisateur facultatif; l'installation ne l'active pas. |
| `docs/` | Architecture, configuration, contrats, exploitation, incidents, campagnes de validation et décisions d'audit. |
| `prompt_orchestrator.md` | Prompt racine et protocole complet de conduite des sessions. |
| `workspace/` | Emplacement optionnel des projets; ignoré par le Git de ce dépôt. Les projets peuvent vivre ailleurs. |
| `.neon/` | Données locales privées du framework : état, locks, événements, archives, qualifications, préparations et handoffs. |

## Cycle d'une session autonome

1. Installer le framework et configurer son `CODEX_HOME` portable.
2. Initialiser une charte de projet valide. Pour une source non Git ou sale, créer une copie séparée avec `neon-project-init SOURCE --isolated-to DESTINATION`.
3. Vérifier l'admissibilité partagée : Git propre, charte, profils, secrets, symlinks, ressources, scan de projet et services requis.
4. Qualifier chaque commande déclarée dans une copie temporaire filtrée et un namespace réseau isolé. Le daemon exige la réussite avant de lancer Codex.
5. L'orchestrateur en lecture seule planifie des voies disjointes; les workers écrivent dans des worktrees isolés.
6. Le pipeline intègre, effectue la QA indépendante avec identifiants vérifiés, conserve les événements et produit un checkpoint/handoff.
7. Le daemon reprend les erreurs transitoires avec backoff; une intervention durable bloque explicitement la session.

## Documentation de référence

| Document | À consulter pour |
| --- | --- |
| [README](../README.md) | Démarrage, configuration de base, préparation et commande CLI. |
| [Exploitation autonome](AUTONOMY_OPERATIONS.md) | Charte, qualification, daemon, reprise, budget et limites d'autorité. |
| [Architecture runtime](ARCHITECTURE_RUNTIME.md) | Flux, modules, isolation et responsabilités. |
| [Configuration](CONFIG_SPEC.md) | Variables, bornes, profils Codex, réseau et capacité. |
| [Contrats](CONTRACTS.md) | Formats JSON, preuves QA, admission et conservation des données. |
| [Runbook incidents](RUNBOOK_INCIDENTS.md) | Diagnostic, reprise et actions après erreurs. |
| [Vérifications et cibles](BENCHMARKS_AND_TESTS.md) | Couverture, campagnes exécutées et validation encore requise. |
| [Registre de l'audit résiduel](AUDIT_RESIDUAL_IMPLEMENTATION.md) | Recommandations de l'audit, dispositions et limites restantes. |
| [Index de l'audit web](AUDIT_INDEX.md) | Référentiel Web optionnel, non normatif, indexé par lignes/thème. |
| [Prompt orchestrateur](../prompt_orchestrator.md) | Règles détaillées pour les cycles, vagues, rôles et handoffs. |
| [Règles des rôles](../plugins/codex-executor/rules/AGENTS.md) | Instructions condensées pour orchestrateur, workers et testeur. |

## Commandes de préparation et de diagnostic

```bash
neon-project-init /chemin/projet --name "Nom du projet"
neon-project-init /chemin/source --isolated-to /chemin/copie-propre
neon-doctor --preflight=/chemin/projet
neon-doctor --qualify=/chemin/projet
neon-doctor --smoke=/chemin/projet
neon-daemon --project=/chemin/projet
```

`--preflight` n'exécute pas les vérificateurs cible; `--qualify` les lance dans un sandbox jetable sans réseau; `--smoke` lance des appels Codex bornés et consomme du quota. Le daemon exige l'admissibilité et la qualification avant le premier appel Codex.

## Limites d'isolation importantes

- Les profils autonomes limitent les commandes, les fichiers et les MCP. La qualification de projet tourne dans un namespace réseau vide.
- BrowserOS n'est autorisé qu'au rôle testeur, sur l'endpoint MCP déclaré, avec une page locale liée à l'onglet du job. Neon contrôle les URL transmises et l'URL active de l'onglet.
- Neon n'intercepte pas les requêtes secondaires qu'une page locale déclenche elle-même. Pour bloquer ces sorties, exécuter BrowserOS sous un compte dédié ou dans un conteneur avec politique réseau restrictive.
- Les entrées `reviewed_by` de la charte enregistrent une revue; le runtime vérifie leur forme et le hash de commande, mais ne peut pas authentifier l'identité de la personne qui a inscrit la revue.
