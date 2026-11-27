# Contrat d'évènements othila-lab — v1

> **Statut :** figé le 6 octobre 2026. Identifiant de version : `othila-lab/1`.
> **Producteurs :** le reporter de la commande `lab` (ce paquet) et le simulateur du serveur othila-lab. **Consommateur :** l'endpoint `POST /api/events` du serveur othila-lab, qui dérive le tableau formateur.
> **Normatif**, sauf la section 6 qui est informative. Les exemples de la section 9 sont versionnés dans [`exemples/`](exemples/) et servent de fixtures au paquet comme au serveur.

## 1. Principes

1. Un évènement est un **fait** daté, jamais un état. Les états (`en échec`, `vert`, `bloqué`…) sont dérivés par le serveur et ne circulent pas. Seule exception, assumée : `step.restored` (section 4.7), qui rapporte l'état local d'une étape travaillée hors session.
2. Un évènement est **immuable** et identifié par un UUID v4 produit par le producteur. Le serveur ignore silencieusement un id déjà reçu : renvoyer un lot est toujours sûr.
3. L'identité est l'**identifiant apprenant émis par le serveur**. L'e-mail ne figure dans aucun évènement.
4. Un évènement invalide est **rejeté individuellement**, avec un motif, sans bloquer le reste du lot.
5. Les champs inconnus sont **ignorés** par le consommateur. Ajouter un champ optionnel ne change pas la version ; retirer, renommer ou changer le type d'un champ exige `othila-lab/2`.

## 2. Transport

- `POST /api/events`, corps JSON : un tableau de 1 à 500 évènements, 1 Mio au plus.
- En-tête `Authorization: Bearer <jeton>`. Jeton apprenant, obtenu par `POST /api/sessions/:code/join`, ou clé formateur.
- Réponse `200` : `{ "accepted": ["<id>", …], "rejected": [{ "id": "<id>", "reason": "<motif>" }, …] }`. Un id déjà connu est compté dans `accepted`.
- Avec un jeton apprenant, la réponse `200` porte en plus un champ optionnel `learner`, le retour du serveur vers le terminal :

  ```json
  { "accepted": ["…"], "rejected": [],
    "learner": { "feedbackEnabled": true,
                 "help": { "state": "pending", "requestedAt": "…", "acknowledgedAt": null } } }
  ```

  `feedbackEnabled` dit si la session demande un avis sur chaque lab. `help` vaut `null` sans demande d'aide ouverte ; `state` vaut `pending` ou `acknowledged`. Un producteur qui ne connaît pas ce champ l'ignore. Le même objet `learner` est rendu par `GET /api/me` (jeton apprenant), pour une commande qui n'a rien à envoyer, et par la réponse qui remet son jeton au terminal (`POST /api/sessions/:code/join`, `GET /api/pairings/:id`). Sa forme est tenue par les ADR-0007 et ADR-0010 du dépôt othila-lab.

  Depuis la 0.17.0, `learner` porte deux champs de plus, optionnels eux aussi :

  ```json
  { "learner": { "feedbackEnabled": true, "help": null,
                 "messages": [ { "id": "…", "at": "…", "kind": "group", "text": "Reprise à 11 h." } ],
                 "feedbackRequestedAt": null } }
  ```

  `messages` : les messages du formateur à afficher à cet apprenant, du plus ancien au plus récent. Un message y figure tant qu'il n'est ni affiché (section 4.12), ni retiré, ni vieux de plus de douze heures. `kind` vaut `group` (au groupe), `direct` (à lui seul) ou `help-reply` (réponse à sa demande d'aide). Le texte fait 1 à 500 caractères, sauts de ligne compris, sans mise en forme : le producteur en retire les caractères de contrôle avant de l'afficher. `feedbackRequestedAt` : l'heure de la dernière demande d'avis du formateur, `null` s'il n'y en a pas ou si les avis sont coupés.

  Depuis la 0.18.0, `learner` porte aussi `rated`, optionnel : `{ "<lab>": <note de 1 à 5> }`, la dernière note de l'apprenant pour chaque lab qu'il a noté, que ce soit depuis ce poste, un autre, ou sa page. La commande s'y fie pour ne pas redemander un avis déjà donné.

  `GET /api/me/messages` (jeton apprenant) rend `{ "messages": [ { "id", "at", "kind", "text", "displayedAt" } ] }` : tous ses messages non retirés de la session, affichés ou non, périmés ou non. C'est ce que lit `lab messages`.
- `400` corps illisible, tableau vide ou trop long ; `401` jeton invalide ; `404` session inconnue ; `413` corps trop gros ; `503` base indisponible. Dans tous ces cas le producteur **conserve** le lot et réessaie plus tard.
- Le reporter ne retire de son outbox que les ids présents dans `accepted` ou `rejected`. Un rejet est définitif : le reporter le journalise localement et n'insiste pas.

## 3. Enveloppe

| Champ | Type | Règle |
|---|---|---|
| `schema` | string | exactement `othila-lab/1` |
| `id` | string | UUID v4, unique par évènement, clé d'idempotence |
| `type` | string | un des onze types de la section 4 |
| `session` | string | code de session, `^[A-Z0-9][A-Z0-9-]{2,31}$` |
| `learner` | string | identifiant apprenant émis par le serveur, UUID |
| `lab` | string ou null | slug `^[a-z0-9][a-z0-9-]{0,63}$`, selon le type (tableau ci-dessous) |
| `step` | string ou null | même slug, selon le type |
| `at` | string | date ISO 8601 avec fuseau, horloge du producteur |
| `source` | string | `reporter`, `simulator`, ou `page` (écrit par le serveur seul, 0.18.0) |
| `payload` | object | selon le type, section 4 |

**`lab` et `step` selon le type.**

| Type | `lab` | `step` |
|---|---|---|
| `session.joined`, `env.checked`, `help.cancelled`, `message.displayed` | `null` | `null` |
| `help.requested` | renseigné, ou `null` | renseigné si `lab` l'est, `null` sinon |
| `feedback.submitted`, `lab.started` | renseigné | `null` |
| les autres types | renseigné | renseigné |

Un `lab` ou un `step` présent là où il doit être nul est rejeté en `lab_forbidden` ; absent là où il est attendu, en `lab_required`.

**Autorisation.** Avec un jeton apprenant, `learner` doit être l'apprenant du jeton et `source` doit valoir `reporter`. Avec la clé formateur, `source` doit valoir `simulator` et la session doit être marquée `simulated`.

**La source `page` (0.18.0).** Les gestes que l'apprenant fait sur sa page (demander de l'aide, annuler, noter un lab, voir un message) deviennent les mêmes évènements que ceux de la commande, avec `source: page`. Seul le serveur en écrit : il crée leur `id`, et leur `at` est son horloge, ramenée à l'horloge apparente du poste quand le dernier envoi de l'apprenant montre qu'elle retarde (jusqu'à dix minutes) : ce qu'il fait ensuite au terminal doit se ranger après ce qu'il a fait sur la page. L'ordre entre les deux suit, comme partout, l'heure effective de la section 5. `POST /api/events` ne les accepte jamais, quel que soit le jeton (`source_not_allowed`).

**Horodatage serveur.** Le serveur ajoute `receivedAt`, son horloge, à l'enregistrement. Ce champ n'est jamais envoyé par le producteur ; s'il est présent dans un évènement reçu, il est ignoré.

**Motifs de rejet.** `schema_unsupported`, `invalid_envelope`, `unknown_type`, `invalid_payload`, `learner_mismatch`, `source_not_allowed`, `session_not_simulated`, `lab_required`, `lab_forbidden`, `session_closed`.

**Session clôturée.** Une session clôturée par le formateur accepte encore pendant 24 heures les évènements de ses apprenants, pour les outbox parties hors ligne avant la clôture. Au-delà, chaque évènement est rejeté avec le motif `session_closed`, et une nouvelle inscription reçoit `409`.

## 4. Types

### 4.1 `session.joined`

Quand : à chaque `POST /api/sessions/:code/join` réussi, y compris une nouvelle arrivée avec un e-mail déjà connu. Émis par le serveur lui-même avec `source: reporter` ; posté explicitement par le simulateur. `lab` et `step` sont nuls.

Payload : `{}`.

### 4.2 `env.checked`

Quand : à chaque `lab env`. `lab` et `step` sont nuls.

| Champ | Type | Règle |
|---|---|---|
| `checks` | array | 1 à 20 éléments |
| `checks[].id` | string | slug ; `node-version`, `npm-registry` et `endpoint` sont toujours présents |
| `checks[].ok` | boolean | |
| `checks[].detail` | string | 0 à 200 caractères, ex. `v24.1.0`, `ETIMEDOUT`, `proxy détecté : http://proxy.ecole:3128` |

Si l'endpoint est injoignable, l'évènement est conservé dans l'outbox et parvient au formateur plus tard, avec `endpoint.ok = false`.

### 4.3 `check.completed`

Quand : à la fin de chaque exécution des checks d'une étape, que le serveur de l'apprenant ait répondu ou non.

| Champ | Type | Règle |
|---|---|---|
| `durationMs` | integer | ≥ 0 |
| `passed` | array de string | slugs des checks passés, peut être vide |
| `failed` | array | éléments `{ id, label, message }` ; `label` 1 à 200 caractères, `message` 0 à 1000 caractères |
| `courseRef` | string | 1 à 100 caractères, sortie de `git describe --tags --dirty --always`, ou `unknown` |
| `stepDigest` | string, optionnel | SHA-256 hexadécimal du module d'étape, 64 caractères ; les fins de ligne CRLF sont ramenées à LF avant le hachage |

Règles : un id de check apparaît au plus une fois, dans `passed` ou dans `failed` ; `passed.length + failed.length ≥ 1`. Quand le serveur de l'apprenant est injoignable, `passed` est vide et `failed` contient un unique élément d'id `server-unreachable`.

### 4.4 `hint.revealed`

Quand : à chaque révélation d'un niveau d'indice par `lab hint`.

| Champ | Type | Règle |
|---|---|---|
| `level` | integer | 1, 2 ou 3 |
| `checkId` | string, optionnel | slug du check visé |

Le reporter révèle les niveaux dans l'ordre ; le serveur ne l'impose pas, pour que le simulateur puisse jouer un profil qui saute un niveau.

### 4.5 `prediction.submitted`

Quand : au premier `lab check` d'une étape qui déclare une prédiction, avant l'exécution des checks.

| Champ | Type | Règle |
|---|---|---|
| `promptId` | string | slug |
| `answer` | string | 1 à 500 caractères |
| `correct` | boolean ou null | `null` pour une question ouverte |

### 4.6 `answer.submitted`

Quand : à chaque `lab submit`, que les checks soient verts ou non.

| Champ | Type | Règle |
|---|---|---|
| `text` | string | 1 à 2000 caractères |

L'état du check au moment de la soumission est dérivé par le serveur, pas envoyé.

### 4.7 `step.restored`

Quand : à chaque `lab join` réussi, une fois par étape ayant une trace dans l'état local de la machine (un check lancé, un indice révélé ou une prédiction donnée), pour les labs du catalogue de la formation, labs intégrés compris. Les évènements partent dans l'ordre du catalogue, à `at` strictement croissants.

C'est l'exception au principe 1 : l'évènement ne rapporte pas un fait mais l'état d'une étape travaillée avant de rejoindre la session, sans session, donc sans évènement. Décision et conséquences : ADR-0006 du dépôt othila-lab.

| Champ | Type | Règle |
|---|---|---|
| `state` | string | `vert`, `en-echec` ou `aucun` (l'étape n'a qu'un indice ou une prédiction) |
| `passed` | integer | ≥ 0, checks passés au dernier run local |
| `total` | integer | ≥ 0, checks de l'étape |
| `runs` | integer | ≥ 0, checks lancés localement |
| `submitted` | boolean | étape soumise localement |
| `hintLevel` | integer | 0 à 3, niveau d'indice le plus haut révélé |
| `acquiredHintLevel` | integer ou null | 0 à 3, niveau d'indice figé à l'acquisition des points ; `null` si l'étape n'est pas acquise |
| `prediction` | object ou null | `{ promptId, answer, correct }`, mêmes règles qu'en 4.5 ; `null` sans prédiction |

Règle : le serveur **ignore** un `step.restored` sur une étape qui a déjà un évènement pour cet apprenant. Le direct prime, et rejoindre deux fois ne change rien.

### 4.8 `help.requested` (0.14.0)

Quand : à chaque `lab aide`.

| Champ | Type | Règle |
|---|---|---|
| `text` | string, optionnel | 1 à 280 caractères |

`lab` et `step` sont ceux de l'étape sur laquelle l'apprenant demande de l'aide. Ils valent tous deux `null` s'il n'a encore touché aucune étape.

### 4.9 `help.cancelled` (0.14.0)

Quand : à `lab aide --annuler`. `lab` et `step` sont nuls.

Payload : `{}`. Sans demande ouverte, le serveur l'accepte et l'ignore.

### 4.10 `feedback.submitted` (0.14.0)

Quand : quand l'apprenant donne une note à un lab, à la fin du lab ou par `lab avis`.

| Champ | Type | Règle |
|---|---|---|
| `rating` | integer | de 1 à 5 |
| `comment` | string, optionnel | 1 à 1000 caractères |

`lab` est obligatoire et `step` vaut `null` : l'avis porte sur le lab entier. L'étape atteinte par l'apprenant n'est pas envoyée, le serveur la dérive. Le serveur accepte un avis même si la session n'a pas activé les avis : c'est la commande `lab` qui s'abstient de demander.

### 4.11 `lab.started` (0.16.0)

Quand : à chaque `lab start <lab>`, lab intégré compris. `lab` est obligatoire, `step` vaut `null`.

Payload : `{}`.

C'est le départ d'un lab : sans lui, le temps passé sur un lab n'est pas mesurable. À lui seul il ne fait pas d'un lab un lab commencé (section 6) : il compte comme signe de vie, et ne change ni l'étape courante, ni le progrès, ni les points.

### 4.12 `message.displayed` (0.17.0)

Quand : chaque fois que le poste affiche un message du formateur pour la première fois, qu'il ait été poussé dans `learner.messages` ou lu par `lab messages`. `lab` et `step` valent `null`.

Payload :

| Champ | Type | Description |
|---|---|---|
| `messageId` | string, uuid | l'identifiant du message affiché |

C'est l'accusé d'affichage : tant qu'il n'est pas arrivé, le serveur représente le message, et le poste, qui retient ce qu'il a affiché, ne le montre pas deux fois. Il part par la boîte d'envoi, donc au plus tard à la commande suivante. Le serveur ne le rejette jamais à cause du message visé : un identifiant inconnu, retiré, ou adressé à un autre apprenant est accepté et ignoré. L'heure d'affichage retenue est celle du premier accusé. **Il ne compte pas comme signe de vie** (section 6) et ne change rien au tableau.

## 5. Validation et ordre

- Le serveur enregistre dans l'ordre d'arrivée. La dérivation trie par `effectiveAt = min(at, receivedAt)`, puis par `receivedAt`. Un `at` dans le futur est ainsi ramené à l'heure de réception, pas rejeté.
- Pour une session `simulated`, `effectiveAt = at` : le temps est celui de la ligne de temps virtuelle, et la réception n'intervient ni dans l'ordre ni dans les seuils. Sans cela, un simulateur accéléré, dont les `at` dépassent l'horloge réelle en quelques secondes, verrait tous ses évènements ramenés à l'instant de réception.
- Un évènement visant un lab ou une étape absents du catalogue de la session est accepté ; l'étape est ajoutée en fin de grille.
- Le serveur ne vérifie pas `stepDigest` en v1 ; il le stocke.
- Les validations de forme sont implémentées en Zod côté serveur ; les exemples de la section 9 doivent tous passer, et chaque motif de rejet a au moins un contre-exemple dans les tests.

## 6. États dérivés (informatif)

Cette section décrit ce que le serveur calcule à partir des évènements. Elle guide l'implémentation de `deriveBoard` et n'engage pas les producteurs.

**Horloge.** `now` est l'horloge du serveur pour une session réelle, le plus grand `at` reçu pour une session `simulated`.

**État d'une étape, par apprenant.** Le dernier évènement de l'étape parmi `check.completed` et `answer.submitted` décide :

- `inactif` : aucun évènement sur l'étape ;
- `en échec` : dernier `check.completed` avec `failed` non vide ;
- `vert` : dernier `check.completed` avec `failed` vide ;
- `soumis` : un `answer.submitted` postérieur au dernier `check.completed`, assorti de l'état de ce check (`vert`, `en échec`, ou `aucun` si jamais lancé).

**Progrès.** Un `check.completed` dont le nombre de `passed` dépasse strictement celui du précédent `check.completed` de la même étape et du même apprenant ; le premier run compte comme progrès si `passed` n'est pas vide. Le passage à `vert` compte toujours.

**Blocage.** Une étape ni `vert` ni `soumis` est bloquée si l'un des deux seuils est atteint : nombre d'indices révélés sur l'étape ≥ `hintLevelForBlocked` (défaut 2), ou `now − lastProgressAt ≥ minutesWithoutProgress` (défaut 10), `lastProgressAt` étant le dernier progrès ou, à défaut, le premier évènement de l'étape. `blockedSince` est le plus ancien des deux déclencheurs. L'écran trie par durée active de blocage décroissante (voir « Temps actif »).

**Étape courante.** Celle du dernier évènement de l'apprenant portant un `lab` et une étape.

**Dernier signe de vie.** `lastSeenAt` est le plus grand `effectiveAt` de l'apprenant, `message.displayed` excepté (un poste peut afficher un message sans que personne ne soit devant) ; « silencieux depuis » vaut le temps actif écoulé depuis `lastSeenAt` (voir « Temps actif »).

**Hors ligne reconstitué.** Pour une session réelle seulement : tout évènement dont `receivedAt − at` dépasse 60 secondes définit un intervalle `[at, receivedAt]` affiché comme période travaillée hors ligne ; les intervalles qui se chevauchent sont fusionnés. Pour une session simulée, cette reconstitution est désactivée, puisque `at` y est virtuel.

**Signal collectif.** Pour chaque triplet `(lab, step, checkId)`, les apprenants dont le dernier `check.completed` de l'étape liste ce check dans `failed`. Affiché à partir de `collectiveMinLearners` apprenants (défaut 3).

**Explications.** Tous les `answer.submitted`, avec l'état du dernier check de l'étape au moment de la soumission et le `correct` de la prédiction de l'étape, s'il y en a une.

**Environnement.** Le dernier `env.checked` de l'apprenant : `ok` si tous les checks le sont, sinon la liste des ids en échec.

**Étape rattrapée (0.13.0).** Un `step.restored` appliqué donne à l'étape l'état rapporté : vert, en échec avec `passed / total`, ou une activité sans check pour `aucun`. `submitted` la rend `soumis`, avec l'état rapporté, sans entrée dans les explications. `hintLevel` compte comme des indices révélés, seuil de blocage compris, et `acquiredHintLevel` fixe les points. Son `at` sert de premier évènement, de dernier progrès, de dernier run et, pour une étape verte, de premier vert : une étape rattrapée en échec devient bloquée au bout de `minutesWithoutProgress` après le `join`. L'étape courante devient la dernière étape rattrapée, donc la plus avancée dans le catalogue. Une étape rattrapée en échec ne connaît pas ses checks en échec : elle n'alimente pas le signal collectif tant qu'un `check.completed` ne l'a pas remplacée. Dans l'export, la durée jusqu'au vert reste vide pour une étape qui a commencé par un rattrapage. Une étape acquise (`acquiredHintLevel` non nul) compte comme répondue même si `submitted` est faux, la soumission ayant été rouverte par un nouveau check sur le poste.

**Demande d'aide (0.14.0).** Par apprenant, au plus une demande ouverte. Elle s'ouvre au premier `help.requested` ; un `help.requested` suivant, tant qu'elle est ouverte, en remplace le texte et l'étape sans changer son heure de début. Elle est en attente, puis prise en charge quand le formateur l'a marquée ; un nouveau `help.requested` après la prise en charge la remet en attente. Elle se ferme quand l'apprenant l'annule (`help.cancelled`), quand l'étape demandée passe au vert après la demande (un `check.completed` sans échec sur cette étape), quand le formateur la marque résolue, ou à la clôture de la session. Une demande sans étape ne se ferme pas sur un check. Une demande fermée ne se rouvre pas. La demande n'a aucun effet sur les points, le blocage, le progrès ni le signal collectif ; un `help.requested` n'est pas une activité sur l'étape, mais il compte pour l'étape courante et, comme `help.cancelled` et `feedback.submitted`, pour le dernier signe de vie.

**Avis (0.14.0).** Par apprenant et par lab, le dernier `feedback.submitted` fait foi. Un apprenant a une **activité** sur une étape quand il y a lancé un check, révélé un indice, donné une prédiction ou soumis une explication, ou quand l'étape lui a été rattrapée. Un lab est **commencé** quand l'une de ses étapes a une activité, **fini** quand toutes ses étapes sont soumises ou acquises. Pour chaque avis le serveur dérive, à l'instant de l'avis, si le lab est fini et, sinon, la dernière étape du lab, dans l'ordre du catalogue, où l'apprenant a une activité.

**Temps actif (0.16.0).** Les délais et les durées se comptent en temps actif : le temps écoulé, moins les pauses qui le recouvrent. Une pause est déclarée par le formateur sur le tableau, ou implicite : un silence de toute la session d'au moins 3 heures (aucun signe de présence d'aucun apprenant) est la nuit entre deux journées. Un **évènement de travail** porte du temps : `check.completed`, `hint.revealed`, `prediction.submitted`, `answer.submitted`, `lab.started`, et `help.requested` quand il porte une étape. Les autres sont **transparents** pour les mesures. Un **signe de présence** est tout évènement d'un apprenant. « Sans progrès depuis N minutes » et « silencieux depuis N minutes » se comptent en temps actif ; le blocage par niveau d'indice n'en dépend pas, et l'ancienneté d'une demande d'aide continue de courir pendant une pause.

**Catalogue (0.16.0).** Un lab du catalogue peut porter `duration`, sa durée prévue en minutes (1 à 600), et une étape `hints`, son nombre d'indices (0 à 3). Les deux sont optionnels.

**Points (0.6.0).** Une étape est acquise à la première `answer.submitted` dont le dernier `check.completed` précédent n'a aucun échec ; ses points valent la valeur de l'étape au catalogue (100 par défaut) diminuée de 10, 25 ou 50 % selon le plus haut `hint.revealed.level` antérieur, arrondis à l'entier inférieur. Règle et exemples : [`points/regle.md`](../points/regle.md), [`points/exemples.json`](../points/exemples.json). Aucun changement normatif.

## 7. Évolution

- Un ajout de champ optionnel, de valeur de `detail`, de motif de rejet, ou d'une valeur de `source` que les producteurs existants n'émettent pas, reste en `othila-lab/1`.
- Un nouveau type d'évènement reste en `othila-lab/1` si les consommateurs v1 peuvent l'ignorer sans fausser le tableau ; sinon `othila-lab/2`.
- Retirer, renommer ou changer le type d'un champ, ou rendre obligatoire un champ optionnel, exige `othila-lab/2`. Le serveur accepte alors les deux versions pendant une période de transition annoncée.
- Toute évolution est tracée dans ce document, avec sa date, dans la section « Historique ».

## 8. Historique

- **27 novembre 2026, version 0.18.0 du paquet.** Section 3 : `source` peut valoir `page`, pour les évènements que le serveur écrit quand l'apprenant agit sur sa page ; section 2 : `learner` gagne `rated`, les labs déjà notés ; section 7 : une valeur de `source` nouvelle est une évolution compatible. Aucun producteur existant n'est touché ; la version reste `othila-lab/1`.
- **27 novembre 2026, version 0.17.0 du paquet.** Section 4.12 : nouveau type `message.displayed`, l'accusé d'affichage d'un message du formateur ; section 2 : `learner` gagne `messages` et `feedbackRequestedAt`, et la route `GET /api/me/messages` ; section 6 : `message.displayed` n'est pas un signe de vie. Un serveur antérieur rejette le nouveau type en `unknown_type` ; il n'envoie aucun message, donc aucun accusé ne lui parvient. La version reste `othila-lab/1`.
- **26 novembre 2026, version 0.16.0 du paquet.** Section 4.11 : nouveau type `lab.started`, envoyé par `lab start` ; section 6 : l'étape courante est celle du dernier évènement portant un lab et une étape, le temps actif, et les champs optionnels `duration` et `hints` du catalogue. Un serveur antérieur rejette `lab.started` en `unknown_type` sans fausser le tableau, la version reste `othila-lab/1`.
- **26 novembre 2026, version 0.14.0 du paquet.** Sections 4.8 à 4.10 : trois types, `help.requested`, `help.cancelled` et `feedback.submitted` ; section 3 : la règle de `lab` et `step` par type ; section 2 : le champ optionnel `learner` de la réponse ; section 6 : la demande d'aide et les avis. Un serveur antérieur rejette ces types en `unknown_type` sans fausser le tableau, la version reste donc `othila-lab/1` (section 7).
- **28 octobre 2026, version 0.13.0 du paquet.** Section 4.7 : nouveau type `step.restored`, envoyé au `lab join` ; section 1 : son exception au principe 1 ; section 6 : l'étape rattrapée. Un serveur antérieur le rejette en `unknown_type` sans fausser le tableau, la version reste donc `othila-lab/1` (section 7).
- **10 octobre 2026.** Le contrat et ses exemples rejoignent le dépôt public `othila-academy/lab-cli` et sont publiés dans le paquet `@othila-academy/lab` (0.7.0). Aucun changement de format ; la version reste `othila-lab/1`.
- **7 octobre 2026, version 0.6.0 du paquet.** Section 6 : dérivation des points (informative). Aucun changement de format ; la version reste `othila-lab/1`.
- **7 octobre 2026, console de sessions.** Section 3 : nouveau motif de rejet `session_closed` et règle de la session clôturée. Ajout d'un motif, la version reste `othila-lab/1` (section 7).
- **6 octobre 2026, revue du serveur.** Section 5 : précision pour les sessions `simulated`, `effectiveAt = at`. Clarification de la dérivation, sans changement de format pour les producteurs ; la version reste `othila-lab/1`.

## 9. Exemples

Un fichier par type dans [`exemples/`](exemples/), tous valides contre `othila-lab/1`. Exemple complet d'un `check.completed` :

```json
{
  "schema": "othila-lab/1",
  "id": "6f1c2d9e-3b4a-4c5d-8e7f-9a0b1c2d3e4f",
  "type": "check.completed",
  "session": "GQL-2026-10",
  "learner": "b7e2a1c4-5d6f-4a8b-9c0d-1e2f3a4b5c6d",
  "lab": "n1",
  "step": "observe",
  "at": "2026-10-13T09:42:17.512+02:00",
  "source": "reporter",
  "payload": {
    "durationMs": 1840,
    "passed": ["counter-exposed"],
    "failed": [
      {
        "id": "one-call-per-list",
        "label": "la liste des événements interroge le dépôt des utilisateurs une seule fois",
        "message": "11 accès au dépôt pour 10 événements : regarde la trace du serveur, puis Event.organizer"
      }
    ],
    "courseRef": "lab-n1-start-2-g3f9a1c",
    "stepDigest": "9b74c9897bac770ffc029102a200c5de3f3b2f0c3f1c2d9e3b4a4c5d8e7f9a0b"
  }
}
```
