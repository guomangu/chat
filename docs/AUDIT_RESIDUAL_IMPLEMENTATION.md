# Traitement de l'audit résiduel

Source : audit statique du commit `271139e92c4753f9db162221623df0d8bcba7bb0`. Les modifications ci-dessous ont été apportées après cet audit. Les nouveaux cas de régression sont ajoutés à `test-runtime.mjs` et `test-mcp.mjs`; ils ne sont pas exécutés dans cette modification.

## Recommandations

| # | Recommandation | Disposition |
| ---: | --- | --- |
| 1 | Aligner l'endpoint BrowserOS vérifié avec la configuration MCP et lier les lectures à l'onglet/page autorisés. | **Implémenté pour les appels MCP observables.** Le pré-vol compare l'endpoint de profil à `NEON_BROWSEROS_MCP_URL`; les appels de page exigent le `tab_id` créé pour le job; l'URL active est relue avant et après. **Limite ouverte :** les requêtes réseau secondaires de la page ne sont pas filtrées par Neon. Isoler BrowserOS au niveau OS/conteneur pour garantir l'absence d'egress. |
| 2 | Corriger l'auto-récursion du shim Podman et reproduire le `PATH` réel. | **Implémenté.** Les wrappers résolvent le binaire Podman réel en écartant les shims du framework; un cas de régression place `framework/bin` en tête du `PATH`. |
| 3 | Exécuter obligatoirement les commandes du projet cible avant le mode autonome. | **Implémenté.** Le daemon qualifie toutes les commandes avant son premier appel Codex. L'exécution se fait dans une copie filtrée sous Bubblewrap avec namespace réseau isolé; un rapport privé associe HEAD, charte, commandes et résultats. `neon-doctor --qualify` fournit la même étape manuelle. |
| 4 | Classer les erreurs, reprendre les incidents transitoires avec backoff et signaler les interventions. | **Implémenté.** Pré-vol/orchestrateur distinguent les échecs transitoires et ceux qui exigent un opérateur; backoff exponentiel et `preflight_status`/`intervention_required` persistés. Systemd utilise un délai de 30 secondes, sans plafond global, et ne redémarre pas le code d'intervention 78. |
| 5 | Signaler les erreurs de lecture/JSON invalide et détecter les outils navigateur déclarés. | **Implémenté.** Les erreurs de scan et manifestes sont visibles et bloquantes; `required_tools` participe à la détection navigateur. |
| 6 | Mesurer les cgroups imbriqués et ne pas imposer un worker sous 2 Gio. | **Comportement révisé le 11 décembre 2026 à la demande de l’utilisateur.** La mémoire reste mesurée à titre informatif, mais ne réduit plus la concurrence; le CPU et la configuration la plafonnent. Le test runtime vérifie qu'une RAM détectée faible ne bloque pas quatre workers. |
| 7 | Renforcer la QA avec des identifiants de test et revue des commandes. | **Partiellement implémenté.** La charte impose une entrée de revue par critère, avec IDs, réviseur, date et hash; qualification/QA vérifient les IDs observés. Le runtime vérifie les champs et le hash mais ne peut pas authentifier la personne qui signe la revue ni juger la pertinence sémantique du test. |
| 8 | Partager l'admissibilité entre daemon, doctor et qualification. | **Implémenté.** Les trois parcours appellent la même routine pour les contrôles de dépôt, configuration locale, secrets, symlinks, charte et état Git. |
| 9 | Guider les projets non Git/sales sans toucher aux changements source. | **Implémenté.** `neon-project-init --isolated-to` crée une copie propre, exclut les répertoires d'état/secrets connus, conserve un rapport privé et laisse la source intacte. L'autonomie reste ensuite fondée sur Git et une charte valide. |

## Constats précédents concernés

| Constat antérieur | État après cette mise à jour |
| --- | --- |
| Smoke réel du projet | Les commandes de charte ont une qualification obligatoire séparée du smoke Codex; le smoke des rôles reste distinct. |
| Sécurité BrowserOS | Endpoint et onglet/page contrôlés; isolation des requêtes secondaires toujours à configurer au niveau système. |
| Profil projet partiel | Erreurs de scan, JSON invalide, outils navigateur déclarés et cgroups corrigés. |
| Docker/Podman | Résolution du vrai binaire et test du cas avec le shim en tête de PATH. |
| Nettoyage/ressources | Rétention bornée des archives de jobs, événements, état et qualifications; espace du volume framework vérifié. |
| Reprise après erreur | Backoff transitoire et intervention explicite; les tests runtime ajoutés ne sont pas exécutés ici. |
| Qualité sémantique QA | IDs et revue exigés; pertinence et identité du réviseur demeurent une responsabilité humaine. |
| Capacité de l'hôte | Les limites CPU des cgroups imbriqués plafonnent la concurrence; la mémoire détectée reste informative. |
| Détection navigateur | Intention déclarée dans `required_tools` prise en compte. |
| Agrégation de tokens | Correctif préexistant conservé; mesure réelle non revalidée ici. |
| Couverture de régression | Cas de régression ajoutés; campagne correspondante non lancée. |
| Documentation | README, documentation de référence, règles des rôles et sommaire mis à jour. |
| Support universel des projets | Copie guidée fournie; un projet autonome doit encore être un dépôt Git propre avec charte valide. |

## Validation restante

La suite de régression doit être lancée dans un environnement équipé avant une longue session autonome. Il faut aussi confirmer l'isolation réseau de BrowserOS au niveau du compte ou du conteneur utilisé et faire relire les commandes de vérification des chartes par une personne responsable du projet.
