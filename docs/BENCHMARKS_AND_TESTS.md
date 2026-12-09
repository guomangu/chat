# Vérifications et cibles

Scénarios automatisés dans `plugins/codex-executor/server/test-mcp.mjs`:

- boucle identique arrêtée à la 3e occurrence et cycle alterné détecté;
- mock Codex réel interrompu par `CodexRunner` à la 3e commande identique;
- watchdog, fingerprint normalisé, redaction et archive tronquée;
- tick d'orchestrateur borné, config sans secrets;
- parser Evidence-First refuse `COMPLETE` sans commande réussie;
- ownership guard, worktree isolés et rejet des modifications hors périmètre;
- FSM atomique, recovery après crash, leases TTL;
- collecteur parallèle de learnings, lint doc et sélection ciblée.
- pré-vol du framework (config, disque, Git, processus des ports et doc-gardener), superviseur `--watch`, attente sans job.

Cibles: garde de boucle <60 s; tick dans la cadence configurée; sortie LLM ≤4000 caractères hors chemin de log; aucun secret dans runtime-config ou transcript.
