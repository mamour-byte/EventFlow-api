# Architecture EventFlow API

## 1. Vue d'ensemble (graphe Mermaid corrigé)

Corrections par rapport à la version initiale du diagramme :

- **Cycle `ORDERS ↔ TICKETS` supprimé** : `OrdersModule` n'importe jamais `TicketsModule`. L'émission des billets est déclenchée par un événement **`order.paid`** persisté dans l'**Outbox transactionnel** dans la même transaction SQL que le passage de la commande à `PAID`. `TicketsModule` consomme cet événement et publie `tickets.issued` (Outbox) vers `NotificationsModule`.
- **`NOTIF` est un consommateur asynchrone** (via Outbox + ports `MailerPort`/`StoragePort`), pas une dépendance synchrone appelée depuis la transaction de paiement.
- **Arête `CHECKIN → ORG` ajoutée** : le contrôle d'accès vient des rôles `OrganizerMember` (`CHECKIN_AGENT`, `STAFF`, `ADMIN`, `OWNER`), jamais l'inverse.
- **`CATEGORIES` / `Category`** : module `Categories` (ou sous-ressource d'`Events` à terme) représenté sans collision de nom avec la table `Category`.
- **`ANALYTICS` isolé en lecture seule** : projections SQL / read models, aucun module métier n'importe `Analytics`.
- **Infrastructure explicite** : ports (`PaymentGateway`, `StoragePort`, `MailerPort`, `TicketInventoryPort`) et adaptateurs (Bictorys réel, Fake local, disque local, Redis rate-limit).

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
    AUTH["auth / users\n(Identity, Sessions, JWT)"]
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

  AUTH --> PG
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
  BICTORYS -- "Webhook signé par header X-Secret-Key\n(POST /api/v1/webhooks/bictorys)" --> PAYMENTS

  %% Découplage par événements Outbox (aucun import direct)
  PAYMENTS -- "dans la même TX SQL :\norder.status = PAID + INSERT Outbox" --> OUTBOX
  ORDERS -- "order.cancelled / order.expired" --> OUTBOX

  OUTBOX -- "handler 'order.paid'\n(async, hors TX de paiement)" --> TICKETS
  TICKETS --> PG
  TICKETS --> STOR
  TICKETS -- "publie 'tickets.issued' (Outbox)" --> OUTBOX

  OUTBOX -- "handler 'tickets.issued'\n(async)" --> NOTIF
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
│   ├── orders/                 # Domaine riche (CA / clean architecture pragmatique)
│   ├── payments/               # Domaine riche (orchestration paiement, webhook, refund)
│   ├── tickets/                # Service d'émission + handler Outbox
│   ├── ticket-types/           # Adaptateur d'inventaire uniquement (pas de CRUD superflu)
│   ├── notifications/          # Service consommateur asynchrone + MailerPort
│   └── ...                     # Autres contextes ajoutés seulement quand le besoin est réel
└── shared/                     # Filtres d'exceptions, intercepteurs, décorateurs HTTP
```

**Règles d'or :**
1. **Clean Architecture riche uniquement là où la complexité métier le justifie** (`orders`, `payments`, plus tard `check-in`). Pas de classes DTO/mapper/entité vides ailleurs : un service + contrôleur + schéma Zod suffit.
2. **Pas d'imports croisés en boucle** : `orders` → `payments` (pour initier une charge) et `payments` ne réimporte pas `orders`. Les déclenchements en sens inverse passent par l'**Outbox** ou des **ports**.
3. **Jamais de `process.env` direct dans les `forRoot()` synchrones** : toujours `forRootAsync({ imports: [ConfigModule], inject: [ConfigService], useFactory: ... })`.
4. **Pas de `P2002` attrapé puis de nouvelles requêtes dans la même `$transaction` PostgreSQL** : une fois PostgreSQL en erreur, la transaction est en état `25P02 (aborted)`. On utilise `createMany({ skipDuplicates: true })`, `ON CONFLICT DO NOTHING` ou `updateMany` (compare-and-swap atomique).

## 3. Cycle de vie d'une commande et cohérence du stock

### Statuts de commande (`OrderStatus`)
`PENDING_PAYMENT → PAID`
`PENDING_PAYMENT → CANCELLED` (action acheteur)
`PENDING_PAYMENT → EXPIRED` (sweeper `expiresAt` dépassé)

Toute transition est un **compare-and-swap SQL** (`UPDATE "Order" SET status = ... WHERE id = ... AND status = 'PENDING_PAYMENT'`), jamais un simple `SELECT` puis `UPDATE` sans garde.

### Réservation de stock atomique
Dans une seule transaction SQL :
1. Vérifier l'événement (`PUBLISHED`, dates de vente) et les prix de référence depuis `TicketType` (jamais depuis le body client).
2. Réserver par ligne dans un ordre **déterministe trié par `ticketTypeId`** (évite les deadlocks `40P01` entre commandes multi-articles) :
   ```sql
   UPDATE "TicketType"
      SET "quantityReserved" = "quantityReserved" + $qty
    WHERE id = $id AND status = 'ACTIVE'
      AND "quantitySold" + "quantityReserved" + $qty <= "quantityTotal"
   ```
   0 ligne affectée ⇒ rollback ⇒ `InsufficientStockException` (HTTP 409). Aucune survente possible, même avec 100 requêtes simultanées.
3. Créer `Order` (`PENDING_PAYMENT`, `expiresAt = now + ORDER_EXPIRATION_MINUTES`, `accessTokenHash` SHA-256) et `OrderItem` (snapshot du nom et du prix unitaire).
4. Appeler le fournisseur de paiement **hors transaction SQL** (un appel réseau Bictorys ne doit jamais tenir un verrou de base). Si l'initiation échoue, on conserve la commande `PENDING_PAYMENT` jusqu'à son expiration (l'acheteur peut relancer un paiement via `POST /orders/:reference/payments`).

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
3. **Vérification serveur-à-serveur obligatoire (`apiVerified`)** avant de créditer : appel `GET /transactions/{id}` avec `X-API-Key` hors transaction, puis contrôle que :
   - le statut API est bien `succeeded` ;
   - `currency` correspond (`XOF`) ;
   - montant brut encaissé `details.amount + details.merchantFees >= payment.amount` et `payment.amount >= order.totalAmount` (montants en FCFA entiers, **sans multiplication par 100** ; `details.amount` étant le net Bictorys) ;
   - `merchantReference` retourné par l'API Bictorys correspond exactement à `Payment.id` (sinon `WebhookEvent` passe en `FAILED` sans retry, la commande n'est pas créditée).
   Le payload webhook seul n'est jamais une preuve suffisante de paiement.
4. **Transitions gardées de `Payment`** : un webhook `failed` arrivé après `succeeded` ne peut pas faire régresser un paiement abouti (`updateMany` avec filtre de statut autorisé).
5. **Réconciliation de secours** : les `Payment` restés `INITIATED`/`PENDING` > 3 min et les `WebhookEvent` `FAILED` éligibles à un retry sont retraités par un job planifié (`@nestjs/schedule`) protégé par un **advisory lock transactionnel PostgreSQL** (`pg_try_advisory_xact_lock` dans `prisma.$transaction`, jamais `pg_try_advisory_lock` de session sur un pool de connexions).

## 5. Transactional Outbox (`OutboxEvent`) au lieu d'un broker externe pour l'instant

- L'événement métier est inséré dans `OutboxEvent` **dans la même transaction SQL** que le changement d'état métier : pas de fenêtre "paiement enregistré mais billets jamais demandés".
- `deduplicationKey` unique (`order.paid:{orderId}`, `tickets.issued:{orderId}`) + `createMany({ skipDuplicates: true })` : la répétition d'un déclencheur n'insère pas deux fois la tâche.
- Le worker (`@Interval`) réclame des lots par `FOR UPDATE SKIP LOCKED` dans une transaction courte (`status = PROCESSING`, `lockedAt = now()`), exécute les handlers **hors transaction** avec un délai d'attente court, puis marque `PUBLISHED` (ou reprogramme `PENDING` avec backoff exponentiel plafonné jusqu'au nombre maximal de tentatives → `FAILED`).
- Les verrous orphelins (`PROCESSING` avec `lockedAt` > 5 min) sont réclamés automatiquement.
- Les événements `order.paid` / `tickets.issued` contiennent uniquement des identifiants (`orderId`, etc.), jamais de tokens bruts ni de secrets. Les tokens QR ne sont détenus en clair qu'en mémoire le temps de générer le PDF ; seul `qrTokenHash` est persisté.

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
- **Logs & erreurs** : `ConsoleLogger` JSON avec `redact` sur les secrets ; `x-request-id` propagé/généré (`randomUUID()`) ; filtre global d'exceptions mappant les exceptions métier et codes PostgreSQL (`23505`/`23503` → 409, `40001`/`40P01` → 409, etc.) sans jamais fuiter stack trace ou secret au client.
- **Santé** : `/health` (liveness sans dépendance externe), `/ready` (readiness : `SELECT 1` PostgreSQL + `PING` Redis avec timeout), tous deux `@SkipThrottle()`.
- **Rate limiting** : `@nestjs/throttler` branché sur `RedisThrottlerStorage` (script Lua atomique `INCR`/`PEXPIRE`/`PTTL` dans Redis partagé). Fail-open documenté avec log d'erreur si Redis est indisponible (l'indisponibilité de Redis est visible via `/ready`), seuils plus stricts sur `POST /orders`.
