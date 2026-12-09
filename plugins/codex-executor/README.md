# Codex Worker MCP Server

Serveur MCP local pour une base de développement ChatGPT/Codex. L’orchestrateur, le testeur et les workers utilisent le modèle configuré dans `.env` : par défaut `gpt-6-luna` avec `reasoning_effort=medium`.

## Rôles du flux fermé

1. L’architecte-concepteur définit la cohérence d’ensemble, les contrats et une méga-vague substantielle, visant au moins trente minutes de boucle utile.
2. Le testeur-coordinateur la répartit entre trois grands objectifs worker indépendants (quatre si capacité configurée et disponible), sur des voies aux chemins disjoints.
3. Les workers réalisent leurs objectifs et rapportent uniquement au testeur, qui vérifie les livrables ensemble, effectue les corrections locales et pilote les reprises ciblées.
4. Après la boucle fermée, le testeur transmet un verdict consolidé à l’architecte; `NEON_MEGAWAVE_MIN_MINUTES=30` règle la cible, sans travail artificiel. Les blocages critiques et VETO sont escaladés immédiatement.

L’installation ne démarre pas le pipeline ni les workers. En phase de développement, le client applique systématiquement le flux multi-agent et choisit quand appeler `codex_wave_pipeline`; si celui-ci est absent, il utilise les outils multi-agent disponibles. Les intégrations navigateur sont facultatives.

## Utilisation portable

`install.sh` ajoute ce serveur à `codex-home/config.toml` avec le chemin du checkout courant. Les données d’exécution sont conservées sous `data/`, qui est ignoré par Git. Pour un autre client MCP, le point d’entrée est `server/index.mjs`.

## Garde-fous et vérification

Le serveur applique les paramètres par défaut de `.env`, les limites de chemins, le suivi des commandes, les voies de cache et les plafonds de concurrence/temps. Les résultats d’un worker ou du testeur doivent être confirmés en lisant le diff et les sorties de validation.

Une vérification locale peut être lancée depuis la racine du dépôt avec :

```bash
node plugins/codex-executor/server/test-mcp.mjs --unit
```
