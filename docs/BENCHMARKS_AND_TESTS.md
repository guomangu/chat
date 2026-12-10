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

## Contrôles supplémentaires requis pour le mode autonome

La suite doit couvrir, avant activation en environnement réel :

- le daemon relance après redémarrage, refuse un deuxième PID/session et ne démarre pas de service pendant l'installation;
- `HALTED_BUDGET` est irréversible sans `--reset-session`, et la pipeline refuse les vagues après échéance ou hors du projet lié;
- les locks interprocessus sérialisent les transitions et évitent de perdre les mises à jour concurrentes des jobs;
- le timeout du tour, la réserve de clôture et le drainage terminent proprement les jobs et tuent les groupes après le délai;
- les jobs d'écriture sans whitelist sont refusés; `danger-full-access`, push, publication, fusion PR, déploiement et changements de production restent bloqués en session autonome même avec `allow_destructive`;
- l'environnement worker exclut les variables secrètes, sauf les deux identifiants explicitement réservés au testeur; les logs masquent les valeurs courtes et noms sensibles;
- le pré-vol bloque les secrets suivis par Git et chaque commande Git du pipeline a un timeout;
- un `COMPLETE` est rejeté si un critère manque, si le critère n'est pas copié exactement ou si la commande/code ne correspondent pas aux événements réels du job QA;
- le planificateur émet le bon schéma, exactement le nombre de tâches configuré et des critères concrets; les handoffs utilisent le même schéma que le checkpoint et n'affirment pas qu'un état est verrouillé sans preuve.

Cette liste décrit les contrôles attendus, pas un résultat d'exécution. Consigner séparément les commandes et sorties réellement obtenues pour chaque campagne de validation.

Cibles: garde de boucle <60 s; tick dans la cadence configurée; sortie LLM ≤4000 caractères hors chemin de log; aucun secret dans runtime-config ou transcript.
