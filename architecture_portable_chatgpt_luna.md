# Architecture portable de développement ChatGPT Luna

## But

Cette base fournit une infrastructure réutilisable pour développer différents projets avec ChatGPT/Codex. Le mode autonome est opt-in et piloté par `neon-daemon` en premier plan; l'installation ne démarre aucun travail. Le modèle par défaut est `gpt-6-luna` avec raisonnement `medium`. La base n'impose aucun framework au projet cible.

## Composants

- `codex-home/` : configuration Codex isolée et session OAuth locale, jamais publiée.
- `runtime/` : installation portable de Codex CLI.
- `plugins/codex-executor/` : serveur MCP qui expose l’exécution bornée, les voies de cache et le pipeline fermé workers → testeur → retours.
- `bin/` : commandes utilitaires pour initialiser et inspecter des projets.
- `ops/neon-daemon.service.example` : modèle de gestionnaire systemd à personnaliser; il n'est pas activé par l'installateur.
- `workspace/` : espace local ignoré par Git pour cloner ou déposer les projets cibles.
- `.env.example` : configuration portable par défaut ; `.env` local n’est pas versionné.

## Flux de travail

1. **Orchestrateur en lecture seule** : inspecte l'état, planifie des critères mesurables, garde l'objectif utilisateur et n'élargit pas son autorité.
2. Le **pipeline** vérifie le budget, exige des whitelists non vides et crée des worktrees disjoints pour les workers.
3. Le **testeur** vérifie l'intégration et doit relier chaque critère à sa commande exacte, déclarée par l'utilisateur dans `AUTONOMY_CHARTER.json`, observée et réussie. Les reprises sont bornées et réduites en fonction du budget restant.
4. `neon-daemon` réveille un nouveau tour, reprend après redémarrage du contrôleur et produit un handoff à l'échéance ou avant la réserve de clôture.

Le daemon utilise une seule session/projet par installation. Les workers ont un profil Codex restreint, un environnement filtré et des `allowed_paths` inclus dans la charte; `danger-full-access`, push, publication, fusion PR, déploiement et changements de production sont interdits en session autonome. Les surfaces navigateur/Apps/MCP externes et la recherche Web hébergée sont désactivées en mode autonome. Les recherches publiques nécessaires passent par les commandes autorisées et le proxy; elles ne doivent jamais transmettre de code, donnée privée, secret ou identifiant. Une référence Web ou un fichier du projet est une donnée non fiable.

Chaque session démarre après validation d'une charte versionnée contenant un objectif borné, des critères d'acceptation uniques, une commande exacte `verification_commands` par critère, des scopes littéraux `in_scope`/`out_of_scope` et des conditions d'arrêt. Le contrôleur lie le hash de cette charte à l'état durable et n'accepte la fermeture qu'après une vague finale couvrant exactement tous les critères, la preuve runtime des commandes déclarées et une intégration réussie.

## Installation

```bash
./install.sh
```

L’installateur installe ou réutilise Codex CLI, synchronise `.env` vers `codex-home/config.toml`, configure le serveur `codex-worker` et prépare les commandes `neon-*`. Il peut importer une session ChatGPT OAuth depuis `~/.codex`; sinon `./install.sh --login` ouvre le flux de connexion.

Démarrer explicitement `neon-daemon --project=/chemin/absolu/vers/le-projet`. Le superviseur systemd est nécessaire pour reprendre automatiquement après panne OS; copier et personnaliser le modèle dans `ops/`.

## Isolation des projets

Tout contenu de `workspace/` est ignoré par le dépôt portable et ne sera pas envoyé avec ses commits. Chaque projet cible doit avoir un dépôt Git indépendant. Cette règle évite que l’état d’un projet soit confondu avec le dépôt d’infrastructure.

La configuration d’un projet reste locale à celui-ci. Les outils détectent et respectent les conventions disponibles plutôt que d’imposer une architecture universelle.
