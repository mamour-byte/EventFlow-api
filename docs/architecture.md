# Architecture EventFlow API

## 1. Vue d'ensemble (graphe Mermaid corrigé)

Corrections par rapport à la version initiale du diagramme :

- **Cycle `ORDERS ↔ TICKETS` supprimé** : `OrdersModule` n'importe jamais `TicketsModule`. L'émission des billets est déclenchée par un événement **`order.paid`** persisté dans l'**Outbox transactionnel** dans la même transaction SQL que le passage de la commande à `PAID`. `TicketsModule` consomme cet événement et publie `tickets.issued` (Outbox) vers `NotificationsModule`.
- **`NOTIF` est un consommateur asynchrone** (via Outbox + ports `MailerPort`/`StoragePort`), pas une dépendance synchrone appelée depuis la transaction de paiement.
- **Arête `CHECKIN → ORG` ajoutée** : le contrôle d'accès vient des rôles `OrganizerMember` (`CHECKIN_AGENT`, `STAFF`, `ADMIN`, `OWNER`), jamais l'inverse.
- **`CATEGORIES` / `Category`** : module `Categories` (ou sous-ressource d'`Events` à terme) représenté sans collision de nom avec la table `Category`.
- **`ANALYTICS` isolé en lecture seule** : projections SQL / read models, aucun module métier n'importe `Analytics`.
- **Infrastructure explicite** : ports (`PaymentGateway`, `StoragePort`, `MailerPort`, `TicketInventoryPort`, `PromoCodeInventoryPort`) et adaptateurs (Bictorys réel, Fake local, disque local, Redis rate-limit, Prisma pour l'inventaire stock/promo).
- **Remboursements pilotés par le domaine `payments`** (Phase 0 livrée) : `PaymentsService` publie `refund.succeeded` dans l'Outbox dans la même TX que la transition `Refund` → `SUCCEEDED` ; `NotificationsService` est abonné à **quatre** événements Outbox (`tickets.issued`, `order.cancelled`, `order.expired`, `refund.succeeded`).
- **Authentification first-party + sessions opaques** (Phase 1 / M2 livrée) : `AuthenticationModule.forRoot({})` et `AuthorizationModule.forRoot()` sont globaux et enregistrés après `ThrottlerModule` pour garantir l'ordre `ThrottlerGuard → AuthenticationGuard → AuthorizationGuard`. `OpaqueSessionProvider` (`order: 0`, via `AuthenticationRegistry`) vérifie chaque requête en base (`AuthSession.tokenHash`, `revokedAt IS NULL`, `expiresAt > now`, `User.status = ACTIVE`) : **aucune JWT de session**, aucun `InMemorySessionStore`. Voir §7.

```mermaid
flowchart LR
  subgraph Client["Clients"]
    WEB["Web / Mobile (Acheteur)"]
    BO["Back-office Organisateur"]
  end

  subgraph Core["Socle applicatif (src)"]
    HTTP["main.ts : Helmet, CORS, Préfixe /api/v1,\nStandardSchemaValidationPipe (Zod), RequestId"]
    THROTTLE["ThrottlerGuard global\n(RedisThrottlerStorage via ioredis)"]
    HEALTH["HealthModule : /health & /ready\n(Terminus + Prisma + Redis)"]
  end

  subgraph Modules["Modules métier (un module = un bounded context)"]
    AUTH["auth / users\n(Identity, sessions opaques\nAuthSession / AuthToken)"]
    ORG["organizers\n(Organizer, OrganizerMember,\nInvitations, AuditLog)"]
    EVENTS["events\n(Event, Cycle de vie publication)"]
    CATEGORIES["categories\n(Category)"]
    TICKET_TYPES["ticket-types\n(TicketType + TicketInventoryAdapter\nsans CRUD superflu)"]
    ORDERS["orders\n(Domaine riche : commande, réservation,\nexpiration, annulation, idempotence)"]
    PAYMENTS["payments\n(Domaine riche : charge, webhook,\nréconciliation, remboursements)"]
    TICKETS["tickets\n(Émission idempotente, QR, PDF,\nvérification token)"]
    CHECKIN["check-in\n(Scan QR, atomicité d'entrée,\nanti-rejeu)"]
    NOTIF["notifications\n(NotificationsService + MailerPort\nconsommateur asynchrone)"]
    ANALYTICS["analytics\n(Lecture seule : projections,\nKPIs, rapports — module terminal)"]
  end

  subgraph Infra["Infrastructure partagée (ports & adaptateurs)"]
    PG[(PostgreSQL 17\n+ Prisma 7 + adapter-pg)]
    REDIS[(Redis 7\nRate-limit partagé)]
    OUTBOX[["Outbox PostgreSQL\n(table OutboxEvent)\nWorker + advisory locks"]]
    PGW{"PaymentGateway (port)\n├─ BictorysGateway\n└─ FakePaymentGateway"}
    STOR["StoragePort\n(disque local ./storage,\nremplaçable par S3)"]
    MAIL["MailerPort\n(dev: fichiers .eml/.html\nprod: provider SMTP)"]
  end

  BICTORYS["Bictorys API\n(Mobile Money Wave / Orange Money,\nTest vs Live)"]

  WEB --> HTTP
  BO --> HTTP
  HTTP --> THROTTLE
  THROTTLE --> REDIS
  THROTTLE -- "guards globaux :\nAuthenticationGuard -> AuthorizationGuard" --> AUTH

  AUTH --> PG
  AUTH -. "emails de secrets\n(direct post-commit, hors Outbox)" .-> MAIL
  ORG --> PG
  EVENTS --> CATEGORIES
  EVENTS --> ORG
  EVENTS --> PG
  CATEGORIES --> PG
  TICKET_TYPES --> PG

  ORDERS --> EVENTS
  ORDERS --> TICKET_TYPES
  ORDERS --> PG
  ORDERS --> PAYMENTS

  PAYMENTS --> PG
  PAYMENTS --> PGW
  PGW --> BICTORYS
  BICTORYS -- "Webhook header X-Secret-Key\n(POST /api/v1/webhooks/bictorys)" --> PAYMENTS

  %% Découplage par événements Outbox (aucun import direct)
  PAYMENTS -- "dans la même TX SQL :\norder.paid / refund.succeeded / order.expired" --> OUTBOX
  ORDERS -- "order.cancelled / order.expired" --> OUTBOX

  OUTBOX -- "handler 'order.paid'\n(async, hors TX de paiement)" --> TICKETS
  TICKETS --> PG
  TICKETS --> STOR
  TICKETS -- "publie 'tickets.issued' (Outbox)" --> OUTBOX

  OUTBOX -- "handlers 'tickets.issued', 'order.cancelled',\n'order.expired', 'refund.succeeded' (async)" --> NOTIF
  NOTIF --> MAIL
  NOTIF -. "lit les PDF via StoragePort" .-> STOR

  CHECKIN --> ORG
  CHECKIN --> EVENTS
  CHECKIN --> TICKETS
  CHECKIN --> PG

  ANALYTICS -. "SQL lecture seule uniquement\n(jamais importé par un autre module)" .-> PG

  HEALTH --> PG
  HEALTH --> REDIS
```

## 2. Arborescence et frontières de modules

```
src/
├── main.ts                     # Bootstrap durci (Helmet, CORS, pipes, préfixe, hooks, Swagger)
├── app.module.ts               # Assemblage : imports explicites, pas de @Global() métier
├── config/                     # registerAs(...) + validation Zod stricte de l'environnement
├── core/                       # Briques transverses pures (types partagés)
├── infrastructure/
│   ├── database/               # DatabaseModule + PrismaService (adapter PrismaPg) + TxContext
│   ├── redis/                  # RedisModule (ioredis) + RedisThrottlerStorage (Lua atomique)
│   ├── logger/                 # Logger JSON + redaction des secrets
│   ├── health/                 # /health (live) & /ready (ready: DB + Redis)
│   ├── payment/                # Port PaymentGateway + module sélecteur PAYMENT_DRIVER
│   │   ├── bictorys/           # client HTTP, mapper, gateway Bictorys
│   │   └── fake/               # FakePaymentGateway (PAYMENT_DRIVER=fake interdit en prod)
│   ├── queue/                  # Transactional Outbox : service, worker, advisory locks
│   └── storage/                # StorageService local (protection path traversal)
├── modules/
│   ├── auth/                   # Service simple : contrôleur Zod -> AuthService / AuthSessionService -> PrismaService
│   │                           # + OpaqueSessionProvider, PlatformPolicy, token-hasher, DTO mappés explicitement
│   ├── orders/                 # Domaine riche (CA / clean architecture pragmatique)
│   ├── payments/               # Domaine riche (orchestration paiement, webhook, refund)
│   ├── tickets/                # Service d'émission + handler Outbox
│   ├── ticket-types/           # Adaptateur d'inventaire uniquement (pas de CRUD superflu)
│   ├── notifications/          # Service consommateur asynchrone + MailerPort
│   └── ...                     # Autres contextes ajoutés seulement quand le besoin est réel
└── shared/                     # Filtres d'exceptions (GlobalExceptionFilter + extraction SQLSTATE Prisma 7
                                # via utils/sql-error.util.ts), events Outbox, utils crypto/advisory-lock, etc.
```

**Règles d'or :**
1. **Clean Architecture riche uniquement là où la complexité métier le justifie** (`orders`, `payments`, plus tard `check-in`). Pas de classes DTO/mapper/entité vides ailleurs : un service + contrôleur + schéma Zod suffit.
2. **Pas d'imports croisés en boucle** : `orders` → `payments` (pour initier une charge) et `payments` ne réimporte pas `orders`. Les déclenchements en sens inverse passent par l'**Outbox** ou des **ports**.
3. **Jamais de `process.env` direct dans les `forRoot()` synchrones** : toujours `forRootAsync({ imports: [ConfigModule], inject: [ConfigService], useFactory: ... })`.
4. **Pas de `P2002` attrapé puis de nouvelles requêtes dans la même `$transaction` PostgreSQL** : une fois PostgreSQL en erreur, la transaction est en état `25P02 (aborted)`. On utilise `createMany({ skipDuplicates: true })`, `ON CONFLICT DO NOTHING` ou `updateMany` (compare-and-swap atomique).

## 3. Cycle de vie d'une commande et cohérence du stock

### Statuts de commande (`OrderStatus`)
`PENDING_PAYMENT → PAID` (paiement réussi ou commande à 0 XOF)
`PENDING_PAYMENT → CANCELLED` (action acheteur avec `x-order-access-token`)
`PENDING_PAYMENT → EXPIRED` (sweeper `expiresAt` dépassé, sous advisory lock)
`PAID → PARTIALLY_REFUNDED → REFUNDED` (ou `PAID → REFUNDED`, pilotés uniquement par `applyRefundSucceededInTx`)

Toute transition est un **compare-and-swap SQL** (`updateMany` avec filtre de statut source) sous verrou `Order ... FOR UPDATE` (ou advisory lock pour le sweeper), jamais un simple `SELECT` puis `UPDATE` sans garde. La libération du quota promo et du stock à l'annulation/expiration n'a lieu que lorsque le `updateMany` gardé `PENDING_PAYMENT → CANCELLED|EXPIRED` affecte exactement 1 ligne (`count === 1`).

### Réservation de stock atomique et garde-fous de vente
Dans une seule transaction SQL :
1. Vérifier l'événement (`PUBLISHED`, `organizer.status === ACTIVE`, `visibility === PUBLIC` sinon `409 EVENT_NOT_PUBLIC`, `endsAt > now` sinon `409 EVENT_ALREADY_ENDED`) et les prix de référence depuis `TicketType` (jamais depuis le body client).
2. Pour chaque tarif : statut `ACTIVE` ou `SOLD_OUT` admis par le port d'inventaire (`INACTIVE` → `409 TICKET_TYPE_UNAVAILABLE`), fenêtres `salesStartAt > now` → `409 TICKET_SALES_NOT_STARTED` et `salesEndAt <= now` → `409 TICKET_SALES_ENDED`, bornes `minPerOrder`/`maxPerOrder` par commande (sommées par `ticketTypeId` après déduplication des lignes du panier).
3. Réserver par ligne dans un ordre **déterministe trié par `ticketTypeId`** (évite les deadlocks `40P01` entre commandes multi-articles) :
   ```sql
   UPDATE "TicketType"
      SET "quantityReserved" = "quantityReserved" + $qty
    WHERE id = $id AND status IN ('ACTIVE', 'SOLD_OUT')
      AND "quantitySold" + "quantityReserved" + $qty <= "quantityTotal"
   ```
   0 ligne affectée ⇒ rollback ⇒ `InsufficientStockException` (**409 `INSUFFICIENT_STOCK`**). Une course qui épuise le dernier stock renvoie donc toujours `INSUFFICIENT_STOCK` (et non `TICKET_TYPE_UNAVAILABLE`). Aucune survente possible, même avec 50+ requêtes simultanées.
4. **Synchronisation `TicketType.status`** (`syncTicketTypeSaleStatus`) : après chaque réservation, confirmation, libération ou remise en vente, `status` passe automatiquement de `ACTIVE` à `SOLD_OUT` quand `quantityTotal - quantitySold - quantityReserved = 0` (et inversement `SOLD_OUT → ACTIVE` dès qu'il redevient `> 0`), **sans jamais toucher un type passé `INACTIVE` manuellement**.
5. **Codes promo atomiques (`PromoCodeInventoryPort`)** : un seul code par commande (comparaison en majuscules ; `PromoDiscountType.PERCENTAGE` = pourcentage 1 à 100, `FIXED_AMOUNT` = remise fixe en XOF plafonnée au sous-total). Le quota est **réservé à la création** par `UPDATE "PromoCode" ... SET "redemptionsCount" = "redemptionsCount" + 1` gardé par `isActive`, fenêtre de validité et `maxRedemptions` (`count = 0` → `PromoCodeUnavailableException` 409 `PROMO_CODE_UNAVAILABLE`, rollback de la réservation de stock). Il n'est **libéré** (`GREATEST(0, "redemptionsCount" - 1)`) que sur transition effective `PENDING_PAYMENT → EXPIRED` ou `PENDING_PAYMENT → CANCELLED` (`count === 1`), jamais à `PAID` ni sur une commande déjà terminale.
6. **Commission plateforme figée (`commissionAmount`)** : `OrderPricingService` calcule dans la TX `commissionAmount = floor((subtotalAmount - discountAmount) * clamp(trunc(organizer.commissionRateBps), 0, 10000) / 10000)`. Cette commission est **prélevée sur le reversement organisateur (`Payout`, Phase 5)**, ne s'ajoute pas au prix payé : `feeAmount = 0` et `totalAmount = subtotalAmount - discountAmount`. `commissionAmount` est persisté dans `Order`, mappé sur `OrderEntity` et exposé par `OrderPresenter`.
7. Créer `Order` (`PENDING_PAYMENT`, `expiresAt = now + ORDER_EXPIRATION_MINUTES`, `accessTokenHash` SHA-256) et `OrderItem` (snapshot du nom, du prix unitaire et du `lineTotal`).
8. Pour `totalAmount > 0` uniquement : appeler le fournisseur de paiement **hors transaction SQL**. Si l'initiation échoue, la commande reste `PENDING_PAYMENT` jusqu'à son expiration (relance possible via `POST /orders/:reference/payments`).

### Commandes à montant nul (promo 100 %, billets à 0 XOF)
Une commande `totalAmount === 0` **n'appelle jamais** le PSP (`createCharge` jamais invoqué pour `amount <= 0`) :
- `PaymentsService.completeZeroAmountOrder({ orderId, method })` verrouille `Order FOR UPDATE`, vérifie `totalAmount === 0` (sinon `OrderTotalNotZeroException`), confirme la réservation de stock (`quantityReserved` → `quantitySold`), expire les paiements ouverts, upsert un `Payment` `SUCCEEDED` `amount = 0` avec `idempotencyKey = 'zero:' + orderId`, `providerTransactionId = null` et **`method` conservée** (jamais `FREE_MONEY` forcé : Free Money est l'opérateur télécom Sénégalais, pas un synonyme de gratuité), passe `Order` à `PAID` (`paidAt`) et insère `OutboxEvent('order.paid')` (`deduplicationKey = 'order.paid:' + orderId`) dans la même TX. Le quota promo reste consommé.
- Si la commande est déjà `PAID`, la méthode est idempotente et renvoie le `Payment` 0 XOF existant sans reconfirmer le stock ni toucher le quota promo. Hors TX, si `PAYMENT_DRIVER=fake`, `completeZeroAmountOrder` **draine l'Outbox de façon synchrone** (`outboxWorker.drain(50)`) pour émettre les billets et l'email avant de répondre.
- `initiatePayment` route tout `totalAmount === 0` vers cette voie avant les gardes `PENDING_PAYMENT`/`isExpired` ; `OrdersController.initiatePayment` l'accepte aussi sur une commande gratuite déjà `PAID`.
- `CreateOrderUseCase.ensureZeroAmountCompleted` rejoue ce chemin idempotent non seulement sur `PENDING_PAYMENT` mais aussi sur `PAID` (lorsque `totalAmount === 0`) : ainsi, sous 20 créations parallèles avec la même `Idempotency-Key`, **toutes** les réponses `201` renvoient `status: PAID` avec la liste `tickets` complète (jamais un instantané vide entre le commit `PAID` et la fin du drain d'un voisin), avec un seul `Payment`, 0 appel PSP, 0 événement Outbox en échec et un seul email de billets.

### Remboursements (`PaymentsService`, moteur livré en Phase 0)
> **Phase 0 n'expose aucune route HTTP de remboursement.** Le point d'entrée est `PaymentsService.requestRefund(...)` (appelable en code et testé en intégration/concurrence sur `eventflow_test`) ; sa route HTTP protégée par rôle (`OWNER`/`ADMIN` organisateur, admin plateforme) sera câblée en Phase 2.

- **Modèle de données** : table `RefundTicket` (`refundId`, `ticketId`, `amount` avec `chk_refund_ticket_amount > 0`, `releasedAt` nullable, `@@unique([refundId, ticketId])`) et **index unique partiel** `ON "RefundTicket"("ticketId") WHERE "releasedAt" IS NULL`. Un billet ne peut donc être rattaché qu'à **un seul remboursement non libéré à la fois**, garanti par PostgreSQL même en concurrence multi-processus.
- **Gardes ordonnées sous `Order FOR UPDATE`** :
  1. Recherche `Refund` par `idempotencyKey` interne `rfd:${orderId.slice(0,8)}:${sha256(key).slice(0,32)}` **avant tout** (même hors TX en fast-path) → replay idempotent.
  2. `Payment` du domaine `SUCCEEDED` ou `PARTIALLY_REFUNDED` avec `amount > 0` et `providerTransactionId` présent, sinon `409 PAYMENT_NOT_REFUNDABLE` (inclut commandes gratuites et paiement déjà totalement `REFUNDED`).
  3. Budget restant `payment.amount - sum(Refund.amount où status IN (INITIATED, PENDING, SUCCEEDED))` positif, sinon `409 REFUND_AMOUNT_EXHAUSTED` (vérifié avant les billets : un `Refund` `INITIATED` bloque le budget).
  4. Billets verrouillés `FOR UPDATE` triés par `id` : hors commande → 404 `TICKET_NOT_FOUND` ; statut autre que `ACTIVE` (`CHECKED_IN` accepté uniquement si `allowCheckedIn: true`) ou déjà lié à un `RefundTicket` actif → `409 TICKET_NOT_REFUNDABLE`.
- **Allocation exacte au XOF (`allocateRefundShares`)** : parts fixes calculées par différence de planchers cumulés (`cum_i` sur la liste complète et ordonnée des billets de la commande) appliquées à `netBase = subtotalAmount - discountAmount`, donc indépendantes du lot demandé et sommées exactement à `netBase`. Le lot est ensuite plafonné à `budgetRemaining` (redistribution cumulative garantissant `sum = budgetRemaining` et `part_i <= share_i`).
- **Idempotence en concurrence (coalescence)** : `gateway.refund` est appelé hors TX avec `refund.idempotencyKey` interne. Les requêtes concurrentes portant la même clé (trouvées par `fastExisting`, `existingInTx` ou rattrapage d'unique `P2002`/`23505` via `extractSqlOrPrismaCode`) attendent l'issue plutôt que de renvoyer un `INITIATED` intermédiaire ou de rappeler le PSP :
  - enregistrement synchrone d'une promesse partagée dans `inFlightRefundGatewayCalls` (clé `refund.id`) avant tout `await`, retirée en `.finally` après application en base **et** drain Outbox fake ;
  - le créateur attend son propre appel PSP sans polling (retourne `INITIATED` immédiatement si timeout retryable) ; les replays (`awaitConcurrentRefund`) attendent la promesse locale puis relisent, avec un polling de secours de 5 s maximum (pas de 100 ms) si un créateur d'un autre processus laisse encore le `Refund` `INITIATED`.
- **Gestion de l'appel PSP hors TX** : `'succeeded'` → `applyRefundSucceededInTx` + drain Outbox fake hors TX ; `'pending'` → `PENDING` + `providerRefundId` ; `PaymentProviderException` non retryable → `FAILED` (`markRefundFailed` sous `Order FOR UPDATE`, `RefundTicket.releasedAt = now`, billets toujours `ACTIVE` et retentables) ; erreur retryable → reste `INITIATED` pour la réconciliation de fond. `requestRefund` logue un `warn` et retourne le `Refund` persisté, sans propager l'exception PSP.
- **Point unique `applyRefundSucceededInTx`** : réentrant (`refund.status === SUCCEEDED` ou `updateMany` gardé `count !== 1` → sortie immédiate). Pour un `Refund` ayant des `RefundTicket` actifs : billets `ACTIVE`/`CHECKED_IN` liés → `REFUNDED` ; remise en vente du stock (`restockRefunded` agrégé par `ticketTypeId` croissant) sauf si `restock: false`, `Event.status === CANCELLED` ou `Event.endsAt <= now` ; `Payment` → `REFUNDED` ou `PARTIALLY_REFUNDED` selon la somme des `Refund` `SUCCEEDED` ; `Order` → `REFUNDED` (tous billets remboursés ou somme `>= totalAmount`) sinon `PARTIALLY_REFUNDED`. Un `Refund` sans `RefundTicket` (paiement tardif hors stock sur commande `EXPIRED`) passe à `SUCCEEDED` sans toucher billets/`Payment`/`Order`. Dans tous les cas, **un seul** `OutboxEvent` `refund.succeeded` (`refund.succeeded:${refundId}`) et **un seul** `AuditLog` `REFUND_SUCCEEDED` par remboursement abouti.
- **API Bictorys `refund` — spécificité vérifiée** : `PUT /transactions/{id}/refund` **sans body**, réponse **`202` asynchrone**, remboursement **complet** côté PSP et **sans clé d'idempotence native** Bictorys. `BictorysGateway.refund` retourne donc toujours `'pending'` ; la confirmation `SUCCEEDED` provient exclusivement de la vérification serveur-à-serveur (`getRefund`/`getTransaction` : `refundedAmount`, `refundedAt`, statut `refunded`) ou de la synchronisation webhook. C'est pourquoi la coalescence côté API est essentielle pour ne jamais envoyer deux `PUT .../refund` concurrents.
- **Webhooks et réconciliation (non-rétrogradation et remboursements manuels PSP)** :
  - `processWebhookEvent` décide selon `gateway.getTransaction(txId).status` vérifié en ligne (`currency`, `grossAmount >= payment.amount >= order.totalAmount`, `merchantReference === payment.id`), jamais sur `payload.status`.
  - Un webhook `succeeded` tardif sur une commande `PARTIALLY_REFUNDED`/`REFUNDED` retourne `ORDER_NOT_CREDITABLE` sans rétrograder quoi que ce soit ; `reconcilePayment` est un no-op sur un paiement `SUCCEEDED`/`PARTIALLY_REFUNDED`/`REFUNDED`.
  - `syncRefundsWithProviderInTx` : ignore les paiements hors `SUCCEEDED`/`PARTIALLY_REFUNDED`/`REFUNDED` (`REFUND_IGNORED`) ; applique d'abord les `Refund` ouverts locaux (`INITIATED`/`PENDING` par `createdAt, id`), puis calcule `unreflectedAmount = max(0, min(remainingBudget, floor(raw.refundedAmount) - totalSucceededLocal))`. Si `> 0` (remboursement manuel sur le dashboard Bictorys), choisit le **préfixe minimal** de billets candidats (`ACTIVE`/`CHECKED_IN` non liés, triés `id`) dont la somme des parts fixes non plafonnées atteint `unreflectedAmount`, alloue précisément `unreflectedAmount` sur ce préfixe, crée un `Refund` de réconciliation (`idempotencyKey = psp-refund:<paymentId>:<hash>`) et l'applique. L'idempotence des rejeux vient du budget non reflété qui retombe à `0` après application.
  - `reconcileRefund(refundId)` : `PENDING` et `INITIATED` vérifiés via `gateway.getRefund` (repli `getTransaction`) hors TX ; `succeeded` → succès appliqué (+ drain fake) et `true` ; `failed` → `markRefundFailed` ; erreur ou `pending` → `false` (`INITIATED` passe à `PENDING` sur réponse `pending`).
  - `PaymentsReconciliationService` (`@Cron(EVERY_MINUTE)` hors tests) reprend les paiements ouverts > 3 min, les `Refund` `PENDING` et les `Refund` `INITIATED` > 3 min, et les webhooks `FAILED` éligibles (`reconcileNow()` retourne `{ paymentsChecked, refundsChecked, webhooksRetried }`).

### Sécurité d'accès pour un acheteur invité
- Le token d'accès est dérivé en **HMAC-SHA256** (`ORDER_ACCESS_TOKEN_SECRET` ou à défaut `BICTORY_WEBHOOK_SECRET`, message `eventflow:order-access:v1:{orderId}`, sortie `base64url`). Seul son **hash SHA-256** (`accessTokenHash`) est persisté : le token n'est jamais stocké en clair. Le déterminisme par `(secret, orderId)` permet à un replay idempotent (même `Idempotency-Key` + email, insensible à la casse) de retourner le même `accessToken` sans le lire depuis la base.
- `GET /orders/:reference`, `POST /orders/:reference/payments` et `POST /orders/:reference/cancel` exigent le header `x-order-access-token` comparé via hash SHA-256 + `timingSafeEqual` (digest de taille fixe).
- **Téléchargement des PDF de billets (2 routes, aucune ne sert un billet remboursé/annulé)** :
  - `GET /api/v1/orders/:reference/tickets/:publicCode/pdf` (recommandée) : header `x-order-access-token` vérifié par `assertOwnershipAndGetEntity` (401 `ORDER_ACCESS_DENIED` sinon), puis appartenance du billet à la commande (`404 TICKET_NOT_FOUND` si billet d'une autre commande), statut `ACTIVE` ou `CHECKED_IN` exigé (`409 TICKET_NOT_VALID` sinon). Aucun `qrToken` dans l'URL.
  - `GET /api/v1/tickets/:publicCode/pdf?token=<qrToken>` (historique, conservée) : `401` si token manquant ou hash différent de `qrTokenHash` (`timingSafeEqual`), `409 TICKET_NOT_VALID` si le billet n'est plus `ACTIVE`/`CHECKED_IN`. Les query strings sont exclues des chemins loggués et du champ `path` de la réponse (`?token=` ne fuit ni dans les logs HTTP ni dans `GlobalExceptionFilter`).
  - Les deux réponses sont des `StreamableFile` `application/pdf` (`Content-Disposition: inline; filename="<publicCode>.pdf"`) avec l'en-tête **`Cache-Control: private, no-store`**.
  - À l'émission (`issueForOrder`), en plus du PDF `tickets/<publicCode>.pdf`, l'image PNG du QR est persistée sous `tickets/<publicCode>.qr.png` (permettra en Phase 4 de régénérer le PDF après modification du nom participant sans toucher à `qrTokenHash`). `attendeeName`/`attendeeEmail`/`attendeePhone` restent `null` en Phase 0 (le PDF imprime `buyerName`).
- Le presenter HTTP ne renvoie jamais `accessTokenHash`, `qrTokenHash` ou `providerMetadata` interne.

### Confirmation (`PAID`) et expiration concurrentes
Quand le webhook indique un paiement réussi :
- On tente une transition gardée `PENDING_PAYMENT → PAID` **et** la conversion `quantityReserved -= qty`, `quantitySold += qty` dans la même transaction que l'insertion `OutboxEvent('order.paid')` (`deduplicationKey = "order.paid:" + orderId`).
- Si la commande est déjà `PAID` : no-op (idempotent).
- **Paiement tardif sur commande `EXPIRED`** (l'utilisateur a payé sur le lien Wave après expiration) :
  - Le paiement est enregistré `SUCCEEDED` (l'argent a réellement été encaissé côté opérateur).
  - On tente une **ré-acquisition atomique du stock** (même UPDATE conditionnel). Si le stock est disponible → commande `PAID` + émission des billets via `order.paid`.
  - Si le stock n'est plus disponible → la commande **reste `EXPIRED`**, un `Refund` est créé avec le motif `LATE_PAYMENT_OUT_OF_STOCK` et remboursé via `PaymentGateway` **hors transaction**. Aucune survente, aucun argent perdu sans trace.

### Sécurité d'accès pour un acheteur invité
- Le token d'accès est dérivé en **HMAC-SHA256** (`ORDER_ACCESS_TOKEN_SECRET` ou à défaut `BICTORY_WEBHOOK_SECRET`, message `eventflow:order-access:v1:{orderId}`, sortie `base64url`). Seul son **hash SHA-256** (`accessTokenHash`) est persisté : le token n'est jamais stocké en clair. Le déterminisme par `(secret, orderId)` permet à un replay idempotent (même `Idempotency-Key` + email, insensible à la casse) de retourner le même `accessToken` sans le lire depuis la base.
- `GET /orders/:reference`, `POST /orders/:reference/payments` et `POST /orders/:reference/cancel` exigent le header `x-order-access-token` comparé via hash SHA-256 + `timingSafeEqual` (digest de taille fixe).
- Le presenter HTTP ne renvoie jamais `accessTokenHash`, `qrTokenHash` ou `providerMetadata` interne.

## 4. Sécurité et fiabilité des paiements Bictorys

Vérifié dans la documentation officielle Bictorys (`docs.bictorys.com`) :

1. **Authentification du webhook par le header `X-Secret-Key`** (et non par un HMAC de corps qui n'existe pas dans leur spec). Comparaison en temps constant : SHA-256 des deux chaînes puis `crypto.timingSafeEqual`. Mauvais header ⇒ HTTP 401, aucun événement persisté.
2. **Pas d'identifiant d'événement unique dans le payload** : un `pending` puis un `succeeded` partagent le même `id` de transaction. Clé d'idempotence composite stockée dans `WebhookEvent.externalEventId` :
   `bictorys:{eventType}:{transactionId}:{status.toLowerCase()}`.
   Insertion idempotente via `createMany({ skipDuplicates: true })` : un webhook rejoué 10 fois ne fait le travail qu'une fois.
3. **Vérification serveur-à-serveur obligatoire (`apiVerified`)** : `processWebhookEvent` appelle `gateway.getTransaction(txId)` (`GET /transactions/{id}` avec `X-API-Key`) hors transaction et **branche sur `details.status` retourné par l'API PSP, jamais sur `payload.status` du webhook** (un webhook `succeeded` dont la transaction est en réalité `refunded` côté PSP déclenchera la branche remboursement, pas un crédit aveugle). Pour un crédit (`succeeded`), contrôle que :
   - le statut API est bien `succeeded` ;
   - `currency` correspond (`XOF`) ;
   - montant brut encaissé `details.amount + details.merchantFees >= payment.amount` et `payment.amount >= order.totalAmount` (montants en FCFA entiers, **sans multiplication par 100** ; `details.amount` étant le net Bictorys) ;
   - `merchantReference` retourné par l'API Bictorys correspond exactement à `Payment.id` (sinon `WebhookEvent` passe en `FAILED` sans retry, la commande n'est pas créditée).
   Pour un remboursement côté PSP (`status === 'refunded'` ou `raw.refundedAmount > 0`), `syncRefundsWithProviderInTx` synchronise les `Refund` et billets (cf. §3). Le payload webhook seul n'est jamais une preuve suffisante.
4. **Transitions gardées de `Payment` et d'`Order`** : un webhook `failed`/`cancelled` ou `succeeded` tardif ne peut jamais faire régresser un paiement ou une commande aboutie (`SUCCEEDED`, `PARTIALLY_REFUNDED`, `REFUNDED`, `PAID`, `PARTIALLY_REFUNDED`, `REFUNDED` protégés par `updateMany` gardés et relecture après synchronisation des remboursements PSP).
5. **Réconciliation de secours** : `PaymentsReconciliationService` (`@Cron(EVERY_MINUTE)` hors `NODE_ENV=test`) reprend les `Payment` `INITIATED`/`PENDING` > 3 min, les `Refund` `PENDING` et `INITIATED` > 3 min, et les `WebhookEvent` `FAILED` éligibles (`secretVerified`, `attempts < 20`, `nextRetryAt <= now`), en appelant `PaymentsService.reconcilePayment` / `reconcileRefund` / `retryFailedWebhook` qui s'appuient sur les verrous de lignes `FOR UPDATE`, les `updateMany` gardés et la clé unique `WebhookEvent.externalEventId` (sûrs en multi-instance). L'expiration des commandes (`ExpireOrderUseCase` / sweeper) utilise quant à elle `withAdvisoryXactLock('eventflow:orders-expiration-sweeper', ...)` (`pg_try_advisory_xact_lock` dans une transaction PostgreSQL, jamais `pg_try_advisory_lock` de session sur un pool de connexions).

## 5. Transactional Outbox (`OutboxEvent`) au lieu d'un broker externe pour l'instant

- **Atomicité** : l'événement métier est inséré dans `OutboxEvent` **dans la même transaction SQL** que le changement d'état métier : pas de fenêtre « paiement enregistré mais billets jamais demandés » ou « commande annulée sans libérer le stock ni notifier ».
- **Les 5 types émis et leurs handlers (règle absolue : tout type émis a son `outbox.on`)** : `OutboxWorker.processOne` lève explicitement une erreur (`Aucun handler Outbox enregistré pour le type ...`) si un événement n'a **aucun** handler abonné — un type orphelin finirait donc en `FAILED`. Les 5 types émis par l'application ont tous leur(s) consommateur(s) réel(s) et aboutissent à `PUBLISHED` (**0 `FAILED`** en fin de flux nominal et de concurrence) :

  | Type Outbox | `deduplicationKey` | Producteur (dans la TX métier) | Consommateur(s) (`outbox.on`) |
  | --- | --- | --- | --- |
  | `order.paid` | `order.paid:{orderId}` | `PaymentsService` (`promotePaymentToSucceededInTx`, `completeZeroAmountOrderInTx`) | `TicketsService.issueForOrder` (émet les billets + PDF/QR + PNG QR, publie `tickets.issued`) |
  | `tickets.issued` | `tickets.issued:{orderId}` | `TicketsService.issueForOrder` | `NotificationsService` : email de confirmation d'achat **avec PJ PDF** |
  | `order.cancelled` | `order.cancelled:{orderId}` | `CancelOrderUseCase` (uniquement si `PENDING_PAYMENT → CANCELLED` `count === 1`) | `NotificationsService` : email d'annulation + libération du stock, **sans PJ** |
  | `order.expired` | `order.expired:{orderId}` | `ExpireOrderUseCase` (et expiration liée à un paiement tardif hors stock dans `PaymentsService`, `count === 1`) | `NotificationsService` : email d'expiration + libération du stock, **sans PJ** |
  | `refund.succeeded` | `refund.succeeded:{refundId}` | `PaymentsService.applyRefundSucceededInTx` (1 seule fois par transition effective `→ SUCCEEDED`) | `NotificationsService` : email de confirmation de remboursement (montant, recrédit Wave / Orange Money / Free Money), **sans PJ** |

  Tous ces types sont centralisés dans `src/shared/events/outbox-event-types.ts` (aucune chaîne magique dispersée).
- **Déduplication et concurrence du worker** : `deduplicationKey` unique + `createMany({ skipDuplicates: true })` empêchent la double insertion. Le worker (`setInterval` 1 s si `OUTBOX_WORKER_ENABLED=true`, `unref()`) réclame des lots de 20 par `FOR UPDATE SKIP LOCKED` dans une transaction courte (`status = PROCESSING`, `lockedAt = now()`), exécute les handlers **hors transaction** (I/O disque, PDF, email), puis marque `PUBLISHED` (`publishedAt`) ou reprogramme `PENDING` avec backoff exponentiel `min(60s, 500ms * 2^(attempts-1))` jusqu'à `MAX_ATTEMPTS = 20` → `FAILED`. `runOnce()` coalesce les exécutions concurrentes du même worker via une promesse `inFlight` partagée (`this.running && this.inFlight`). Les verrous orphelins (`PROCESSING` avec `lockedAt` > 5 min) sont réclamés automatiquement.
- **Drain synchrone hors TX en mode `PAYMENT_DRIVER=fake`** : pour que le développement local, les tests et la réponse HTTP reflètent immédiatement les billets et les emails sans attendre le timer d'1 s, le code appelle `await this.outboxWorker.drain(50)` **hors transaction SQL** lorsque `gateway.driver === 'fake'` (création gratuite, simulation de paiement `/dev/payments/:id/simulate`, paiement synchrone fake, succès de remboursement et réconciliation). `drain` boucle sur `runOnce()` jusqu'à épuisement des événements dus (max 50 tours). En production (`bictorys`), l'Outbox est traitée de façon asynchrone par le worker.
- **Payloads sans secret** : tous les payloads ne contiennent que des identifiants et références non secrètes (`orderId`, `reference`, `refundId`, etc.) — jamais `accessToken`, `qrToken`, secret webhook ou clé API. Les `accessTokenHash` et `qrTokenHash` en base sont uniquement des empreintes **SHA-256**. Les `qrToken` en clair ne sont détenus en mémoire que le temps de générer le PDF/PNG à l'émission, puis oubliés.

### Notifications email et fichiers de développement
- **Port `MailerPort`** (`src/modules/notifications/mailer.port.ts`) : `MailMessage = { to: string; subject: string; html: string; attachments?: MailAttachment[] }` (`MailAttachment = { filename, content: Buffer, contentType }`). Le contrat est volontairement **HTML uniquement** (pas de champ `text`) ; toutes les valeurs dynamiques interpolées (nom acheteur, référence, codes billets…) passent par `escapeHtml` et les montants par `formatMoney` (`10 000 XOF` avec séparateur d'espace fine/normale). `refund.succeeded` mentionne explicitement le délai/recrédit sur **Wave, Orange Money ou Free Money**.
- **Pièces jointes PDF** : uniquement pour `tickets.issued` (lus via `STORAGE_PORT` aux chemins `tickets/<publicCode>.pdf`, `contentType: 'application/pdf'`). Les emails `order.cancelled`, `order.expired` et `refund.succeeded` n'ont aucune pièce jointe.
- **`DevMailerService`** (driver mail de développement/test) écrit **deux fichiers par email** dans `<STORAGE_DIR>/emails/` (à partir de `crypto.randomUUID()` comme nom de base) :
  - `<uuid>.html` : le corps HTML brut, directement ouvrable dans un navigateur ;
  - `<uuid>.eml` : message MIME complet (RFC 5322) `multipart/mixed` avec en-tête `To: <destinataire>` en clair (vérifiable par test/grep), `Subject:` encodé en RFC 2047 (`=?UTF-8?B?...?=`) et assaini contre toute injection CRLF, partie `text/html; charset="UTF-8"` en base64, et uniquement si `attachments` est non vide, parties `Content-Type: application/pdf; name="<filename>"` / `Content-Disposition: attachment; filename="<filename>"` en base64.

## 6. Socle HTTP & production

- **Configuration** : `ConfigModule.forRoot({ isGlobal: true, validate: validateEnv })` avec schéma Zod. En `production` : `PAYMENT_DRIVER=fake` interdit, `BICTORY_API_KEY` obligatoire si `PAYMENT_DRIVER=bictorys`, `BICTORY_WEBHOOK_SECRET` ≥ 32 caractères, `CORS_ORIGINS` en `https://` uniquement.
- **`main.ts`** :
  - `NestExpressApplication` avec `app.set('trust proxy', TRUST_PROXY)` ;
  - `rawBody: true` pour disposer du corps brut si besoin de HMAC futur ;
  - `helmet()`, CORS whitelist (`CORS_ORIGINS`) + credentials, body JSON limité à `100kb` ;
  - `StandardSchemaValidationPipe` global (`@Body({ schema })`, `@Param('x', { schema })`, `@Query('x', { schema })`) : les clés inconnues sont écartées, les schémas stricts rejettent ;
  - préfixe `api/v1` avec exclusion de `health` et `ready` ;
  - `enableShutdownHooks()` et fermeture propre Prisma/Redis (`app.close()`), timeouts `keepAliveTimeout = 65s` / `headersTimeout = 66s` (cohérence avec reverse proxy) ;
  - Swagger sur `/docs` hors production (ou via `SWAGGER_ENABLED=true` explicite).
- **Logs & erreurs** :
  - **Journalisation et redaction** : `ConsoleLogger` JSON (`src/infrastructure/logger/app-logger.ts`) avec `redact` sur `password`, `token`, `accessToken`, `qrToken`, `qrTokenHash`, `accessTokenHash`, `secret`, `secretKey`, `x-secret-key`, `x-api-key`, `apiKey`, `authorization`, cookies, etc. ; `x-request-id` propagé ou généré (`randomUUID()`). `HttpLoggingInterceptor` (`src/shared/interceptors/http-logging.interceptor.ts`) et `GlobalExceptionFilter` utilisent `(originalUrl).split('?')[0]` : **la query string n'apparaît jamais** dans les logs HTTP ni dans le champ `path` du corps d'erreur JSON (`?token=...` de l'ancienne route PDF incluse).
  - **Format d'erreur uniforme** : `{ statusCode, code, message, timestamp, path, requestId? }` (`GlobalExceptionFilter`). `DomainException` renvoie son `status` et son `code` métier ; `HttpException` conserve son statut ; erreurs de validation renvoyées en 400 sans fuite interne.
  - **Extraction SQLSTATE / code Prisma 7 (`extractSqlOrPrismaCode`, `src/shared/utils/sql-error.util.ts`)** : avec Prisma 7 + `@prisma/adapter-pg`, une violation SQL brute remonte souvent en `PrismaClientKnownRequestError` racine `code = 'P2010'` (ou `'P2002'` pour un unique `create`), le vrai SQLSTATE étant dans `meta.driverAdapterError.cause` sous **`originalCode`** (parfois sans `code`, ex. `23502`, `23505`). L'utilitaire parcourt en **largeur (BFS)** les clés `meta`, `driverAdapterError`, `cause`, `originalError` (profondeur ≤ 8, `Set` anti-cycle), inspecte `originalCode` puis `code` à chaque nœud, et classifie **`/^P\d{4}$/` AVANT `/^[0-9A-Z]{5}$/`** (`'P2010'`/`'P2002'` ont 5 caractères alphanumériques et matchent sinon la regex SQLSTATE, ce qui bloquerait la descente). Il retourne le premier SQLSTATE trouvé, sinon le premier code Prisma `P\d{4}` rencontré. Cet utilitaire sert aussi au rattrapage de course `P2002`/`23505` dans `requestRefund`.
  - **Mapping HTTP des erreurs d'infrastructure** (sans jamais exposer stack trace, requête SQL, nom de colonne/contrainte ni valeur de ligne au client) :
    - `23514` (`check_violation`) → **409 `BUSINESS_RULE_CONFLICT`** (« Cette opération viole une règle de cohérence métier. », `logger.warn` interne avec `sqlCode` et extrait du message tronqué à 500 caractères).
    - `23502` (`not_null_violation`) → **400 `VALIDATION_ERROR`** (« Certaines informations obligatoires sont manquantes. », jamais le nom de la colonne, `logger.warn` interne).
    - `P2034`, `40001`, `40P01` (sérialisation / deadlock) → **409 `CONCURRENCY_CONFLICT`**.
    - `P2002`, `P2003`, `P2004`, `23505`, `23503` (unicité / clé étrangère) → **409 `RESOURCE_CONFLICT`**.
    - `P2025` (enregistrement introuvable) → **404 `RESOURCE_NOT_FOUND`**.
    - `P1001`, `P1002`, `P2024`, `57P03` (connexion / pool / base indisponible) → **503 `DATABASE_UNAVAILABLE`**.
    - Tout autre SQLSTATE non mappé (ex. `42P01` table inexistante, `22P02` type invalide) → **500 `INTERNAL_SERVER_ERROR`** générique (jamais déguisé en 409 métier), log serveur `error` avec stack et `path` assaini.
- **Santé** : `/health` (liveness sans dépendance externe), `/ready` (readiness : `SELECT 1` PostgreSQL + `PING` Redis avec timeout), tous deux `@SkipThrottle()`.
- **Rate limiting** : `@nestjs/throttler` branché sur `RedisThrottlerStorage` (script Lua atomique `INCR`/`PEXPIRE`/`PTTL` dans Redis partagé). Fail-open documenté avec log d'erreur si Redis est indisponible (l'indisponibilité de Redis est visible via `/ready`), seuils plus stricts sur `POST /orders`.
- **Guards globaux (Phase 1)** : ordre d'enregistrement `ThrottlerGuard → AuthenticationGuard → AuthorizationGuard` (`AppModule.imports`). Les routes publiques héritent de `@Public()` (`/auth/*` publics, `/health`, `/ready`, `/tickets/*`, `/webhooks/bictorys`, `/dev/payments/*`, racine). Les routes commandes utilisent `@Authenticate({ optional: true }) + @Can.Anyone()` pour résoudre la session **si présente** sans bloquer l'invité, et `GlobalExceptionFilter` mappe `record.errorCode` (`UNAUTHORIZED`, `MFA_REQUIRED`, `EMAIL_NOT_VERIFIED`) sans exposer `errorCode` dans la réponse.

## 7. Phase 1 — Authentification, sessions et double accès commandes (M2 livrée)

- **`auth` = service simple** (`src/modules/auth/`) : `auth.controller.ts` (Zod `@Body({ schema })` / `@Query({ schema })`, aucun pipe local) → `auth.service.ts` / `session.service.ts` → `PrismaService`. Aucune classe DTO/mapper/entité vide, aucun CA lourd, aucun `passwordHash` ni `tokenHash` renvoyé (DTO mappés explicitement dans `auth.types.ts`). Aucun `@Global()` sur `AuthModule`, aucun cycle de modules (il importe seulement `DatabaseModule` + `NotificationsModule` pour `MAILER_PORT`).
- **Sessions opaques révocables** : `randomBytes(32).toString('base64url')`, uniquement `sha256(token)` persisté dans `AuthSession.tokenHash` ; `AuthenticationGuard` + `OpaqueSessionProvider` revalident la session **en base à chaque requête** (`revokedAt IS NULL`, `expiresAt > now`, `User.status = ACTIVE`) : révocation immédiate, aucune fenêtre JWT. Bearer `Authorization: Bearer <token>` ou cookie `eventflow_session` HttpOnly / SameSite=Lax / `Secure` en prod / TTL `AUTH_SESSION_TTL_DAYS` (7 par défaut, `AUTH_SESSION_TTL_HOURS` optionnel prioritaire). Rotation de refresh sérialisée par `updateMany` gardé en premier dans la transaction (`count === 1`), donc 10 refresh parallèles → exactement 1 succès et 9 `401`.
- **CSRF (mutations par cookie uniquement)** : `Origin` normalisé présent dans `CORS_ORIGINS`, ou à défaut `Sec-Fetch-Site ∈ {same-origin, none}` ; sinon `403 CSRF_FORBIDDEN`. Vérifié dans `OpaqueSessionProvider` **et** explicitement dans `/auth/refresh` et `/auth/logout` (routes `@Public()` qui court-circuitent le provider). Bearer exempt.
- **Anti-énumération et hachage** : `verify(password, user?.passwordHash)` toujours exécuté avant tout rejet (dummy hash pour les comptes inconnus) ; `register` / `forgot-password` renvoient `202` avec le même corps générique. `User.passwordHash` = scrypt via `PasswordHasher` global (`logN: 17` en prod, `logN: 10` en tests) ; `AuthToken.tokenHash` = HMAC-SHA256 si `AUTH_TOKEN_SECRET` (≥ 32 caractères) est configuré, sinon SHA-256.
- **Emails de secrets hors Outbox (§4.6 choix 1)** : `MailerPort` appelé directement **post-commit**, dans un `try/catch` loggué sans token ni lien. Aucun secret en clair dans `OutboxEvent.payload`, `AuditLog` ni les logs HTTP (les 5 types Outbox restent inchangés). Liens `${APP_PUBLIC_URL}/verify-email?token=...` et `/reset-password?token=...` (`APP_PUBLIC_URL` optionnel, défaut `APP_URL`) ; `DevMailerService` écrit `.html` + `.eml`.
- **Rattachement et double accès des commandes (§4.4)** : `CreateOrderInput.userId?` → `Order.userId` renseigné uniquement depuis la session (jamais du body) ; `canAccessOrder` (`src/modules/orders/application/order-access.util.ts`) autorise soit le `x-order-access-token` invité (comportement M1 intact), soit `Order.userId === user.id`, soit un compte à **email vérifié** dont l'email correspond au `buyerEmail` (commandes passées en invité avant la création du compte). `GET /me/orders` paginé expose un presenter strict sans `accessTokenHash`.
- **Google OAuth (sous-lot 1b livré)** : `GET /auth/google` pose un cookie court HMAC (state/nonce/PKCE) et redirige vers Google ; le callback vérifie l’état, échange le code serveur-à-serveur, lie/crée `User` + `AuthAccount` (liaison email uniquement si `email_verified=true`), crée une `AuthSession` opaque puis émet un code d’échange one-time (Redis, 60 s) consommé par `POST /auth/google/exchange` (pose le cookie + renvoie le bearer). Variables : `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_OAUTH_REDIRECT_URI` (toutes définies ensemble).
