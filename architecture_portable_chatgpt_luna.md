# Architecture portable de développement ChatGPT Luna

## But

Cette base fournit une infrastructure réutilisable pour développer différents projets avec ChatGPT/Codex. L’architecte-concepteur, le testeur-coordinateur et les workers partagent le modèle `gpt-6-luna` et le niveau de raisonnement `medium`. La base n’impose aucun framework au projet déposé dans `workspace/`.

## Composants

- `codex-home/` : configuration Codex isolée et session OAuth locale, jamais publiée.
- `runtime/` : installation portable de Codex CLI.
- `plugins/codex-executor/` : serveur MCP qui expose l’exécution bornée, les voies de cache et le pipeline fermé workers → testeur → retours.
- `bin/` : commandes utilitaires pour initialiser et inspecter des projets.
- `workspace/` : espace local ignoré par Git pour cloner ou déposer les projets cibles.
- `.env.example` : configuration portable par défaut ; `.env` local n’est pas versionné.

## Flux de travail

1. **Architecte-concepteur** : audite puis conçoit l’architecture, les contrats, la feuille de route et les intégrations futures, en tenant compte des demandes utilisateur et des références pertinentes.
2. Après la clôture de la conception, il donne au **testeur-coordinateur** une méga-vague cohérente estimée à au moins trente minutes de travail utile.
3. Le testeur répartit la vague entre trois grands objectifs worker indépendants (quatre si configuré et disponible), coordonne les workers et mène la boucle fermée : revue groupée, validations et reprises. Les workers rapportent uniquement au testeur.
4. Le testeur remet un rapport consolidé à l’architecte après la boucle (`NEON_MEGAWAVE_MIN_MINUTES=30`); l’architecte examine le verdict et les preuves, puis prépare la vague suivante.

Le mode multi-agent est systématique pendant les phases de développement, mais l’installation ne lance aucun travail. La cible de trente minutes n’autorise pas à prolonger artificiellement une vague terminée. Un blocage critique ou un VETO est communiqué sans délai. BrowserOS, la recherche Web, les tests E2E et les outils de livraison restent facultatifs et dépendants du projet.

## Installation

```bash
./install.sh
```

L’installateur installe ou réutilise Codex CLI, synchronise `.env` vers `codex-home/config.toml`, configure le serveur `codex-worker` et prépare les commandes `neon-*`. Il peut importer une session ChatGPT OAuth depuis `~/.codex`; sinon `./install.sh --login` ouvre le flux de connexion.

## Isolation des projets

Tout contenu de `workspace/` est ignoré par le dépôt portable et ne sera pas envoyé avec ses commits. Chaque projet cible doit avoir un dépôt Git indépendant. Cette règle évite que l’état d’un projet soit confondu avec le dépôt d’infrastructure.

La configuration d’un projet reste locale à celui-ci. Les outils détectent et respectent les conventions disponibles plutôt que d’imposer une architecture universelle.
