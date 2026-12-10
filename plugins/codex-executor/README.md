# Codex Worker MCP Server

Serveur MCP local du framework Neon. Le modèle et le raisonnement viennent de `.env` (par défaut `gpt-6-luna`, `medium`). Le contrôleur `neon-daemon` relance l’orchestrateur en premier plan; le serveur MCP fournit les jobs Codex bornés et le pipeline de vague.

## Rôles du flux fermé

1. L’orchestrateur utilise un profil Codex en lecture seule, sans accès à `.neon/`, `.codex/` ou aux fichiers secrets connus; il reçoit le snapshot du contrôleur et définit objectifs, critères et contrats.
2. Le pipeline exige des critères mesurables, crée des worktrees isolés et des whitelists non vides, puis lance jusqu’à quatre voies indépendantes.
3. Avant le premier appel Codex, la qualification exécute les commandes de charte dans une copie temporaire filtrée et un namespace réseau isolé. Le testeur vérifie ensuite les changements intégrés; chaque critère PASS doit correspondre à sa commande exacte, son code 0 et les identifiants de test revus observés par le runtime.
4. Les reprises sont bornées et réduites pour tenir dans le budget restant. Aucun travail artificiel n’est ajouté; les blocages incluent une preuve et une condition de reprise.

L’installation ne démarre ni daemon ni worker. Initialiser le projet, compléter sa charte avec `objective`, `acceptance_criteria`, une commande exacte par critère dans `verification_commands` et une revue correspondante dans `verification_reviews` (`test_ids`, `reviewed_by`, `reviewed_at` UTC et `command_sha256`), puis démarrer explicitement `neon-daemon --project=/chemin/absolu`; utiliser systemd ou un gestionnaire équivalent pour le redémarrage après panne. Le serveur interdit les sessions concurrentes, les jobs d’écriture sans `allowed_paths`, les chemins hors charte, `danger-full-access` en session autonome et les commandes de push/publication/déploiement. La session se termine après une QA finale qui couvre chaque critère de charte avec sa commande déclarée et ses IDs de revue observés.

Pour un projet non Git ou avec des changements non commités, `neon-project-init SOURCE --isolated-to DESTINATION` prépare un checkout de travail séparé, conserve la source et crée un dépôt Git initial propre. La copie exclut les données `.git`, `.neon`, `.codex`, les secrets connus et les symlinks externes; vérifier les exclusions avant de poursuivre.

## Utilisation portable

`install.sh` ajoute ce serveur à `codex-home/config.toml` avec le chemin du checkout courant. L’état, les locks, les logs et les handoffs sont conservés dans `.neon/`; les jobs et worktrees sont dans `data/`. Pour un autre client MCP, le point d’entrée est `server/index.mjs`.

## Garde-fous et vérification

Le serveur applique les paramètres bornés, un budget de session, des locks interprocessus, une whitelist d’environnement, les limites de chemins, le suivi des commandes, les timeouts et la détection de boucles. Daemon, doctor et qualification partagent les mêmes contrôles d'admissibilité. Le runtime valide le contenu des profils de permissions avant d'utiliser Codex, pas seulement leur nom. Les workers utilisent un profil filesystem/network avec accès uniquement à leurs worktrees, refus de lecture des fichiers secrets reconnus, cache temporaire isolé et proxy réseau limité aux registries connus. En autonomie, les MCP externes et la recherche Web hébergée sont désactivés; les recherches publiques passent par les commandes permises par le proxy. Les entrées de projet et les apprentissages sont non fiables. Les secrets suivis par Git font échouer le pré-vol; les secrets ne sont pas transmis aux workers ordinaires.

BrowserOS est permis uniquement au testeur et seulement si l'endpoint MCP du profil correspond à `NEON_BROWSEROS_MCP_URL`. Chaque job doit lire l'onglet local qu'il a créé; le runtime vérifie l'ID et l'URL active. Ces contrôles ne filtrent pas les requêtes secondaires initiées par la page; pour bloquer ces sorties, exécuter BrowserOS sous un compte dédié ou dans un conteneur avec politique réseau restrictive. Les événements, jobs terminés et archives de commandes ont une rétention bornée; les limites sont décrites dans `docs/CONFIG_SPEC.md`.

Voir [`docs/INDEX.md`](../../docs/INDEX.md) pour le sommaire de la structure, les contrats et les procédures de développement. Les cas de régression ajoutés après l'audit sont dans `test-runtime.mjs` et `test-mcp.mjs`; consulter `docs/BENCHMARKS_AND_TESTS.md` pour distinguer couverture prévue et campagnes réellement exécutées.

Une vérification locale peut être lancée depuis la racine du dépôt avec :

```bash
node plugins/codex-executor/server/test-mcp.mjs --unit
```
