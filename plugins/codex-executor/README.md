# Codex Worker MCP Server

Serveur MCP local du framework Neon. Le modèle et le raisonnement viennent de `.env` (par défaut `gpt-6-luna`, `medium`). Le contrôleur `neon-daemon` relance l’orchestrateur en premier plan; le serveur MCP fournit les jobs Codex bornés et le pipeline de vague.

## Rôles du flux fermé

1. L’orchestrateur en sandbox lecture seule définit objectifs, critères et contrats.
2. Le pipeline exige des critères mesurables, crée des worktrees isolés et des whitelists non vides, puis lance jusqu’à quatre voies indépendantes.
3. Le testeur vérifie les changements intégrés. Chaque critère PASS doit correspondre à une commande exacte et à un code 0 observés par le runtime.
4. Les reprises sont bornées et réduites pour tenir dans le budget restant. Aucun travail artificiel n’est ajouté; les blocages incluent une preuve et une condition de reprise.

L’installation ne démarre ni daemon ni worker. Démarrer explicitement `neon-daemon --project=/chemin/absolu`; utiliser systemd ou un gestionnaire équivalent pour le redémarrage après panne. Le serveur interdit les sessions concurrentes, les jobs d’écriture sans `allowed_paths`, `danger-full-access` en session autonome et les commandes de push/publication/déploiement.

## Utilisation portable

`install.sh` ajoute ce serveur à `codex-home/config.toml` avec le chemin du checkout courant. L’état, les locks, les logs et les handoffs sont conservés dans `.neon/`; les jobs et worktrees sont dans `data/`. Pour un autre client MCP, le point d’entrée est `server/index.mjs`.

## Garde-fous et vérification

Le serveur applique les paramètres bornés, un budget de session, un verrou interprocessus de pipeline, une whitelist d’environnement, les limites de chemins, le suivi des commandes, les timeouts et la détection de boucles. Les entrées de projet et les apprentissages sont non fiables. Les secrets suivis par Git font échouer le pré-vol; les secrets ne sont pas transmis aux workers ordinaires.

Une vérification locale peut être lancée depuis la racine du dépôt avec :

```bash
node plugins/codex-executor/server/test-mcp.mjs --unit
```
