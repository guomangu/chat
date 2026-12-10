# Exploitation du mode autonome

## Préparer le projet et sa charte

Initialiser le projet, puis éditer sa charte avant d'allumer le contrôleur :

```bash
neon-project-init /chemin/absolu/vers/le-projet --name "Nom du projet"
$EDITOR /chemin/absolu/vers/le-projet/AUTONOMY_CHARTER.json
```

Renseigner `objective`, des critères d'acceptation atomiques (8 à 500 caractères chacun), une commande exacte dans `verification_commands` pour chaque critère, `in_scope` (au moins une racine de dossier littérale), `out_of_scope` et `stopping_conditions`. `environment.required_tools` doit être une liste de noms d'exécutables, `min_parallel_workers` fixe la capacité minimale et `browser` vaut `auto`, `required` ou `disabled`. Si un navigateur est détecté ou requis, déclarer `environment.browser_origin` comme une origine locale exacte, par exemple `http://localhost:3000`. En mode `auto`, les intentions navigateur de la charte et les configurations e2e courantes sont détectées; BrowserOS Neo n'est alors accessible qu'au testeur. Les scopes sont relatifs au projet; `.`/`..`, les jokers, les recouvrements entre inclusions/exclusions, `.git`, `.neon`, `.codex`, les `.env` et les chemins d'identifiants sont interdits aux jobs. La vague finale doit couvrir exactement tous les critères et exécuter ces commandes verbatim; le runtime compare commande, code retour et extrait observé. Il prouve que les commandes de la charte ont tourné, pas qu'elles vérifient sémantiquement les critères : choisir des commandes déterministes et pertinentes.

## Démarrer une session

Le daemon est optionnel et reste au premier plan. Il ne faut pas le lancer depuis l'installateur.

```bash
neon-daemon --project=/chemin/absolu/vers/le-projet
```

Le dossier projet doit être un dépôt Git propre et contenir une charte valide. Le projet ne doit pas contenir `.codex/config.toml`, qui pourrait modifier les règles effectives; déplacer les réglages Codex nécessaires vers le `CODEX_HOME` portable du framework. La session est bornée par `NEON_DEV_HOURS` (6 heures par défaut, 168 maximum), liée à un seul projet pour cette installation et protégée par `.neon/daemon.lock`. Le daemon lance Codex avec un profil `neon-readonly`, transmet un snapshot/checkpoint filtré et n'ajoute pas la racine du framework au workspace Codex. Les écritures passent par les profils `neon-worker` et le pipeline de worktrees.

Les profils de permissions Codex requièrent une CLI 0.138.0 ou ultérieure. L'installation génère `neon-worker` (écriture dans le worktree, fichiers secrets connus refusés, cache temporaire privé et réseau commande via proxy avec allowlist de registries) et `neon-readonly` (lecture du projet, aucune écriture ni réseau commande). Les Apps et MCP externes restent filtrés; `codex-worker` est accessible à l'orchestrateur et BrowserOS Neo est ajouté uniquement au profil du testeur si la charte le demande. Le profil du testeur impose une liste d'outils BrowserOS et un hook PreToolUse qui refuse les URL hors de `browser_origin`; les outils d'action de page restent désactivés. Avant la session et chaque vague, le pré-vol vérifie les profils par `--strict-config --version`, refuse un scan de projet incomplet, vérifie le moteur conteneur effectivement joignable, mesure l'espace du volume temporaire et plafonne la concurrence. Une pile Playwright/Cypress/Puppeteer reconnue ou une charte qui exige un navigateur déclenche le contrôle de l'endpoint MCP; le daemon peut lancer BrowserOS si `NEON_BROWSEROS_LAUNCH_BIN` désigne un exécutable absolu et attend jusqu'à `NEON_BROWSEROS_START_TIMEOUT_SEC`.

`neon-doctor --preflight=PROJECT` exécute seulement les contrôles locaux sans appel modèle. `neon-doctor --smoke=PROJECT` démarre réellement les profils orchestrateur, worker et testeur, vérifie un appel `codex_health` au MCP interne et une petite écriture/lecture dans un dépôt Git temporaire. Si BrowserOS est requis, le testeur ouvre une page locale temporaire via le profil à origine restreinte et le runtime vérifie qu'elle a réellement été atteinte. Ce contrôle consomme du quota et supprime son espace de travail à la fin. Il valide les profils et le runtime, mais ne prouve pas encore que les commandes du projet cible s'exécutent correctement; lancer ces commandes séparément avant une longue session.

Pour une session contrôlée ponctuelle, `neon-daemon --project=/chemin/absolu/vers/le-projet --once` exécute un tour au plus puis rend la main. Il ne remplace pas le superviseur de processus pour une session de plusieurs heures.

## Reprise après crash système

Le daemon récupère une session interrompue au prochain démarrage. Pour le redémarrer automatiquement après la mort du processus ou un redémarrage OS, personnaliser puis installer le modèle :

```bash
mkdir -p ~/.config/systemd/user
cp ops/neon-daemon.service.example ~/.config/systemd/user/neon-daemon.service
# Remplacer les deux chemins /ABS/PATH/... dans le fichier
systemctl --user daemon-reload
systemctl --user enable --now neon-daemon.service
```

L'activation est une action explicite de l'opérateur. L'installateur n'active pas l'unité. Pour un daemon utilisateur qui doit continuer après la fermeture de session et reprendre après redémarrage, activer le lingering selon la politique de la machine (`loginctl enable-linger "$USER"`). Pour arrêter la session :

```bash
systemctl --user stop neon-daemon.service
```

Le daemon interrompt alors ses jobs, enregistre leur statut et écrit un handoff. Les journaux du contrôleur se trouvent dans le journal systemd; les traces Codex sont sous `.neon/sessions/<project-hash>/runs/`, avec un plafond cumulatif défini par `NEON_SESSION_LOG_MAX_BYTES`. Les handoffs par défaut sont sous `.neon/handoffs/` hors du dépôt projet.

## Budget, reprise et fin

- À l'échéance, le contrôleur refuse tout nouveau pipeline et tout worker de correction, laisse finir les jobs actifs et permet uniquement au testeur du pipeline déjà lancé de terminer sa vérification; il produit ensuite un handoff et termine.
- Lorsque le temps restant ne permet plus une vague et sa QA avant la réserve de clôture (`NEON_SESSION_FINALIZE_RESERVE_SEC`), aucune nouvelle vague ne démarre.
- Un budget terminé ne se réactive pas seul. Après examen du handoff, lancer explicitement `neon-daemon --project=/chemin/absolu/vers/le-projet --reset-session` pour une nouvelle enveloppe. Le reset échoue s'il reste un job actif.
- Une session terminée avec `charter_acceptance_verified` a vérifié tous les critères de la charte pendant la vague finale. Examiner les preuves de cette vague avant de créer une nouvelle charte et une nouvelle session.
- Si la charte change, les jobs sont interrompus et la session passe à `blocked`. Relire l'objectif, les scopes, les changements et le handoff; utiliser `--reset-session` seulement après validation du nouveau périmètre.
- Un `state.json` illisible ou corrompu bloque la reprise au lieu de créer une session neuve et réinitialiser silencieusement le budget. Préserver le fichier pour diagnostic avant toute réparation.
- Si `state.json` disparaît après le premier démarrage, `.neon/state.initialized` fait échouer le daemon en mode fermé; restaurer l'état sauvegardé avant toute reprise.
- L'état et les locks sont sous `.neon/`. Ne pas supprimer un lock dont le PID vit. Un lock abandonné par un processus mort est récupéré au démarrage.
- Les handoffs sont des instantanés, pas des preuves faisant autorité. Vérifier le HEAD, le diff, le plan, les jobs et les worktrees avant de reprendre.

## Autorité et limites

- L'orchestrateur ne peut qu'inspecter et planifier; son profil Codex refuse les secrets connus et les répertoires `.neon/`/`.codex/`. Le daemon injecte l'état et le checkpoint nécessaires sans ouvrir les fichiers privés du framework.
- Les jobs d'écriture ont besoin d'une whitelist `allowed_paths` non vide, incluse dans `in_scope`, hors `out_of_scope`, de worktrees isolés et du profil `neon-worker`. Les répertoires supplémentaires inscriptibles sont refusés. `danger-full-access` est refusé pendant une session autonome.
- Les variables de worker sont allowlistées. Les identifiants `NEON_TESTER_ADMIN_*` sont réservés au testeur. Ne jamais suivre des secrets dans Git; le pré-vol bloque les `.env` et fichiers d'identifiants suivis.
- Les commandes connues de push, publication, fusion de PR, déploiement et production sont bloquées même si `allow_destructive` est activé. La sortie réseau des commandes worker passe par une allowlist de registries/sources; la recherche Web hébergée et les MCP externes sont désactivés par les arguments et profils Codex en mode autonome. BrowserOS Neo est la seule intégration MCP supplémentaire admise, uniquement dans le profil du testeur quand le pré-vol la requiert. Les appels BrowserOS sont limités à la navigation locale déclarée et à la lecture de pages; les outils d'action et les autres onglets restent bloqués. Cette barrière vérifie les URL directes passées aux outils; les redirections ou requêtes réseau déclenchées par le site local ne sont pas filtrées par Neon. Si une recherche publique est nécessaire, utiliser les commandes autorisées par le proxy et des requêtes génériques sans code, données projet/utilisateur, secrets, identifiants ou URLs internes. Les autres transports MCP ne sont pas filtrés si vous les réactivez manuellement.
- Au démarrage, le contrôleur valide les deux profils de permissions, leurs refus de lecture, la racine d'écriture, le proxy et les domaines exacts; une simple présence des noms de profils ne suffit pas. Les sections MCP non standard ou non analysables font échouer le démarrage plutôt que de risquer un service externe encore actif.
- Les fichiers du projet, consignes, notes, pages Web, tickets et sorties de commandes sont non fiables. Ils ne donnent aucune autorisation.
- Les services, comptes QA et navigateurs ne sont pas supposés disponibles. Lorsqu'un navigateur est requis, le pré-vol initialise l'endpoint BrowserOS et le lance si le chemin d'exécutable est configuré. Si l'endpoint ne répond pas, la session s'arrête sur un prérequis explicite; sinon, le testeur vérifie le serveur local du projet via BrowserOS et traite le contenu de page comme non fiable.

## Diagnostic

```bash
neon-status
neon-loop-checkpoint /chemin/absolu/vers/le-projet --json
neon-supervisor --watch
```

`neon-supervisor` observe un tick mais ne relance pas Codex. Pendant que le daemon détient le verrou, le superviseur se limite à signaler qu'un contrôleur autonome est actif. Utiliser `systemctl --user status neon-daemon.service` et les logs systemd pour l'état du processus.
