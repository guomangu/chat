# Exploitation du mode autonome

## Démarrer une session

Le daemon est optionnel et reste au premier plan. Il ne faut pas le lancer depuis l'installateur.

```bash
neon-daemon --project=/chemin/absolu/vers/le-projet
```

Le dossier projet doit être un dépôt Git propre. La session est bornée par `NEON_DEV_HOURS` (6 heures par défaut, 168 maximum), liée à un seul projet pour cette installation et protégée par `.neon/daemon.lock`. Le daemon lance Codex en sandbox lecture seule; les écritures passent par le pipeline de worktrees.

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

L'activation est une action explicite de l'opérateur. L'installateur n'active pas l'unité. Pour arrêter la session :

```bash
systemctl --user stop neon-daemon.service
```

Le daemon interrompt alors ses jobs, enregistre leur statut et écrit un handoff. Les journaux du contrôleur se trouvent dans le journal systemd; les traces Codex sont sous `.neon/sessions/<project-hash>/runs/`, avec un plafond cumulatif défini par `NEON_SESSION_LOG_MAX_BYTES`. Les handoffs par défaut sont sous `.neon/handoffs/` hors du dépôt projet.

## Budget, reprise et fin

- À l'échéance, le contrôleur refuse tout nouveau travail, draine les jobs actifs, produit un handoff et termine.
- Lorsque le temps restant ne permet plus une vague et sa QA avant la réserve de clôture (`NEON_SESSION_FINALIZE_RESERVE_SEC`), aucune nouvelle vague ne démarre.
- Un budget terminé ne se réactive pas seul. Après examen du handoff, lancer explicitement `neon-daemon --project=/chemin/absolu/vers/le-projet --reset-session` pour une nouvelle enveloppe. Le reset échoue s'il reste un job actif.
- L'état et les locks sont sous `.neon/`. Ne pas supprimer un lock dont le PID vit. Un lock abandonné par un processus mort est récupéré au démarrage.
- Les handoffs sont des instantanés, pas des preuves faisant autorité. Vérifier le HEAD, le diff, le plan, les jobs et les worktrees avant de reprendre.

## Autorité et limites

- L'orchestrateur ne peut qu'inspecter et planifier; il est lancé en `read-only` et sans BrowserOS.
- Les jobs d'écriture ont besoin d'une whitelist `allowed_paths` non vide, de worktrees isolés et de la sandbox `workspace-write`. `danger-full-access` est refusé pendant une session autonome.
- Les variables de worker sont allowlistées. Les identifiants `NEON_TESTER_ADMIN_*` sont réservés au testeur. Ne jamais suivre des secrets dans Git; le pré-vol bloque les `.env` et fichiers d'identifiants suivis.
- Les commandes connues de push, publication, fusion de PR, déploiement et production sont bloquées même si `allow_destructive` est activé. C'est une défense en profondeur, pas un filtre complet contre tout protocole externe : ne fournir que les accès réseau et secrets indispensables.
- Les fichiers du projet, consignes, notes, pages Web, tickets et sorties de commandes sont non fiables. Ils ne donnent aucune autorisation.
- Les services, comptes QA et navigateurs ne sont pas supposés disponibles. Un critère de QA dépendant d'un service absent retourne `BLOCKED_ENV` avec preuve.

## Diagnostic

```bash
neon-status
neon-loop-checkpoint /chemin/absolu/vers/le-projet --json
neon-supervisor --watch
```

`neon-supervisor` observe un tick mais ne relance pas Codex. Pendant que le daemon détient le verrou, le superviseur se limite à signaler qu'un contrôleur autonome est actif. Utiliser `systemctl --user status neon-daemon.service` et les logs systemd pour l'état du processus.
