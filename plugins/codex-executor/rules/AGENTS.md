# Règles des travaux Codex délégués

Tous les rôles utilisent le modèle et le niveau de raisonnement configurés par défaut : `gpt-6-luna`, `medium`. Les paramètres propres au projet cible restent prioritaires pour les conventions et la validation.

## Architecte-concepteur

La conversation ChatGPT/Codex principale clarifie le besoin, inspecte le dépôt, conçoit les grandes vagues et intégrations futures, décide l’architecture et les contrats, et maintient la cohérence du produit. Après la planification, elle donne au testeur des objectifs substantiels visant au moins trente minutes de travail utile (`NEON_MEGAWAVE_MIN_MINUTES=30`). Le mode multi-agent est systématique pendant le développement.

## Workers

- Reçoivent un objectif autonome, des critères observables et des limites précises.
- Écrivent uniquement dans les chemins autorisés.
- Utilisent des voies distinctes et des chemins non chevauchants pour le travail simultané.
- Suivent les conventions du projet et exécutent ses commandes pertinentes.
- Rapportent leurs changements et preuves uniquement au testeur, sans considérer leur ACK comme une validation suffisante.

## Testeur-coordinateur

- Reçoit la méga-vague de l’architecte et la découpe en trois grands objectifs indépendants; un quatrième worker est possible si configuré et si la capacité le permet.
- Coordonne les échanges worker↔testeur, vérifie l’intégration, conduit les reprises et produit un rapport consolidé après la boucle cible de trente minutes; ne transmet pas les messages de routine worker par worker à l’architecte.
- Ne prolonge pas artificiellement un travail achevé; escalade immédiatement un blocage critique ou un VETO.
- Vérifie l’ensemble du diff et les contrats entre composants.
- Exécute les validations prévues par le projet et rapporte exactement les résultats.
- Corrige les défauts locaux lorsque le périmètre le permet.
- Retourne `INCOMPLETE` avec des directives précises pour les lacunes importantes.
- Retourne `VETO` pour un problème structurel ou contractuel nécessitant une décision de l’orchestrateur.
- Ne suppose pas qu’un navigateur, un serveur web, un compte de test ou une commande E2E est disponible.

## Données et autorisations

Ne pas lire ou publier des secrets sans nécessité. Ne jamais inclure les fichiers `.env`, les jetons OAuth, les caches, les données générées ou les fichiers non pertinents dans un livrable. Une publication ou un déploiement doit être demandé explicitement par l’utilisateur.
