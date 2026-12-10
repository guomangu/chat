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
- filtrage BrowserOS par origine et endpoint MCP, génération du profil/hooks limités, liaison au tab-id du job et invalidation quand la page active sort de l'origine;
- vérificateurs de charte avec reviews/IDs, rejet d'un manifeste JSON invalide, concurrence inchangée avec 1 Gio de RAM détecté et réduction selon la limite CPU;
- routage Podman avec `framework/bin` en tête du `PATH`, sélection du moteur Docker/Podman et récupération des worktrees/caches après interruption;
- rétention plafonnée des logs/événements/jobs, refus d'une configuration `.codex` locale et copie préparatoire filtrée qui exclut `.env`, `.codex` et un symlink externe tout en laissant la source intacte;
- construction des arguments du sandbox de qualification (workspace jetable, `/tmp` isolé et `--unshare-net`). La suite n'exécute pas la qualification Bubblewrap de bout en bout; la validation d'exécution requiert `bwrap` et un projet préparé.

## Dernière campagne exécutée

Le 11 décembre 2026, `node server/test-mcp.mjs --unit` a réussi depuis `plugins/codex-executor` : tests du runtime et protocole MCP hors ligne, y compris la régression qui vérifie que 1 Gio de RAM détecté ne réduit pas la capacité à quatre workers et que la limite CPU continue de la réduire. `./bin/neon-doctor --quick` a aussi réussi (16 contrôles OK, 2 avertissements, 0 erreur) et l'endpoint MCP de BrowserOS Neo répond. Les scénarios Codex réels n'ont pas été lancés par `--unit`; le smoke des trois rôles, la qualification Hoodik et le test public restent à faire après le démarrage du serveur.

La qualification et le smoke BrowserOS dépendent aussi de `bwrap`, d'un projet préparé et, selon la charte, d'un endpoint BrowserOS disponible.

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
- une charte valide est normalisée/hashée; charte modifiée, portée large, `..`, scopes qui se chevauchent ou chemins hors scope interrompent/refusent le pipeline;
- la clôture automatique ne se fait qu'après une vague qui prouve chaque critère de charte et dont la branche d'intégration fusionne sans erreur; `continue`/`blocked` de l'orchestrateur suivent le schéma structuré;
- le crash/restart récupère PID de l'orchestrateur, jobs, drainage et budget épuisé; le runtime vérifie l'identité Linux (boot ID + compteur de démarrage du PID) avant de tuer un PID persistant;
- un JSON d'état corrompu échoue en mode fermé; les locks invalides, stale et vivants ont un comportement interprocessus déterministe;
- les profils Codex bloquent les lectures `.env*`, credentials connus, `.neon/`, `.codex/` et les writes hors worktree, tandis que le proxy ne permet que les domaines configurés;
- l'orchestrateur ne reçoit pas la racine du framework comme workspace; son snapshot/checkpoint filtré couvre l'état nécessaire et les MCP non autorisés restent désactivés;
- `writable_dirs` supplémentaires, jobs autonomes sans parent pipeline valide, jobs après terminal/drain et `.codex/config.toml` local sont refusés;
- les caches de dépendances sont privés au projet et temporaires; l'environnement worker exclut aussi les valeurs `*_EMAIL` et les configurations de registry avec credentials;
- une règle de permission retirée, élargie, inconnue ou combinée à un réglage legacy bloque le lancement; un MCP externe avec un nom TOML cité est désactivé et une déclaration MCP non prise en charge échoue en mode fermé;
- la suppression de `.neon/state.json` après création du marqueur `state.initialized` ne réinitialise pas le budget; les écritures atomiques et leur répertoire sont synchronisés;
- à l'état `blocked`, le contrôleur arrête les jobs actifs avant le handoff; si l'identité PID ne correspond pas, le job devient `orphaned_unverified` et le reset refuse de reprendre tant que le PID reste vivant;
- au drainage, seuls les jobs du pipeline déjà lancé et sa voie testeur désignée peuvent finir; les voies worker/follow-up et les pipelines autonomes sont refusés;
- le schéma d'orchestrateur rejette les rapports sans évidence, blocage, prérequis ou condition de reprise non vides.
- une commande substituée comme `echo` ne peut pas remplacer la commande déclarée pour un critère; le runtime exige la commande exacte, son code zéro et un extrait réellement observé, et la vague finale couvre exactement les critères verrouillés. Cela ne juge pas la pertinence sémantique de la commande si la charte elle-même choisit un vérificateur inadéquat.
- chaque critère a une revue explicite de sa commande, avec SHA-256 et IDs stables présents dans la sortie de qualification et de QA; un ID absent bloque la réussite.
- daemon, doctor et qualification partagent les mêmes refus d'admissibilité; dirty/non-Git source peut être préparée dans une copie propre séparée; la source originale reste intacte.
- scanner de projet signale les erreurs de lecture et les JSON invalides, détecte les outils navigateur déclarés, mesure les cgroups CPU imbriqués, et garde la mémoire détectée à titre informatif sans l'utiliser pour plafonner les workers.
- profils BrowserOS et `NEON_BROWSEROS_MCP_URL` désignent le même endpoint local; un job ne peut lire que le tab-id qu'il a créé et dont l'URL active reste sur l'origine de charte. Le test doit aussi documenter que les requêtes secondaires initiées par la page ne sont pas filtrées par Neon.
- les archives de commandes, événements, jobs persistants et qualifications respectent leurs limites de conservation; le pré-vol vérifie le volume du framework.
- les erreurs transitoires reprennent avec backoff; une intervention nécessaire est visible dans l'état et empêche le redémarrage systemd au code 78.
- les arguments effectifs des sessions autonomes désactivent la recherche Web hébergée pour l'orchestrateur, les workers et le testeur; les MCP/applications non autorisés restent désactivés.

Cette liste décrit les contrôles attendus, pas un résultat d'exécution. Consigner séparément les commandes et sorties réellement obtenues pour chaque campagne de validation.

Cibles: garde de boucle <60 s; tick dans la cadence configurée; sortie LLM ≤4000 caractères hors chemin de log; aucun secret dans runtime-config ou transcript.
