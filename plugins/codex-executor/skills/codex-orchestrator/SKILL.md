---
name: codex-orchestrator
version: 2.0.0
description: Utiliser le serveur MCP Codex pour exécuter des travaux délimités et les vérifier avec gpt-6-luna medium.
---

# Utiliser Codex Worker

L’architecte-concepteur garde la conversation utilisateur, le contexte global et les décisions. Il conçoit les intégrations à venir et maintient la cohérence entre fonctionnalités. Le testeur-coordinateur transforme ses méga-vagues en grands objectifs worker puis ferme la boucle de réalisation et d’audit. Les workers réalisent les objectifs et rendent compte uniquement au testeur. Tous utilisent `gpt-6-luna` avec effort `medium` par défaut.

## Avant une délégation

- Confirmer le dépôt et son état de travail.
- Lire les consignes et commandes de validation du projet.
- Fournir un objectif complet, des critères observables et des limites de fichiers.
- N’utiliser `codex_wave_pipeline` que lorsque le travail s’y prête et que la délégation est autorisée.
- Éviter les voies d’écriture qui se chevauchent.
- Après la planification, le mode multi-agent est systématique en développement : trois workers par défaut (quatre seulement si configuré et disponible), avec objectifs complets visant une boucle workers↔testeur d’au moins trente minutes (`NEON_MEGAWAVE_MIN_MINUTES=30`). Ne pas créer de durée artificielle; consolider les rapports ordinaires après la boucle et escalader immédiatement les blocages critiques/VETO.

## Après une délégation

Lire le statut du pipeline, le verdict du testeur, les changements Git et les résultats de commandes. Un résultat `COMPLETE` ne remplace pas l’inspection des preuves. En cas de `INCOMPLETE`, traiter les directives manquantes avant de conclure. En cas de `VETO`, reprendre les décisions d’architecture avec l’utilisateur ou l’orchestrateur.

Le testeur peut réparer des défauts locaux dans les limites accordées et relancer les validations correspondantes. Il ne doit pas inventer de scripts de test, de navigateur ou de critères absents du projet.

## Sécurité

Choisir une sandbox adaptée à l’objectif. Protéger les secrets, limiter les chemins d’écriture et ne pas publier ou déployer sans demande explicite.
