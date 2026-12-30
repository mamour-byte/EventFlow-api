# Plan d'implémentation — Modules et fonctionnalités à finaliser

> Document de feuille de route technique pour EventFlow API (NestJS 12, Prisma 7, PostgreSQL 17, Redis 7, Bictorys).
> Basé sur l'état réel du code au commit `4434790` (vertical slice commande → paiement → webhook → billets PDF → email dev livré, testé et poussé).
> Règles permanentes : réponses en français ; Clean Architecture riche **uniquement sur `orders` et `payments`** ; services simples ailleurs ; pas de multiplication de modules CRUD ; `PAYMENT_DRIVER=fake` interdit en production ; jamais de token en clair en base (SHA-256 uniquement) ; tests de concurrence sur `eventflow_test` (jamais `eventflow_db`).

---

## 1. État des lieux vérifié

### 1.1 Briques déjà livrées et câblées (`src/app.module.ts`)

| Brique | État actuel | Ce qui est déjà couvert |
| --- | --- | --- |
| Socle HTTP & config | Livré | Validation env Zod (`src/config/env.validation.ts`), filtre global `{ statusCode, code, message, ... }`, throttler Redis (`ThrottlerGuard` global), logger redact, Helmet, rawBody activé, Swagger monté sur `/docs` hors prod ou `swaggerEnabled` (`src/main.ts`). |
| Base de données | Livré | Prisma 7 + adapter pg, `withTransaction`, migration initiale avec CHECK `chk_*` et index uniques partiels. |
| `OrdersModule` (CA) | Livré, à compléter | `CreateOrderUseCase`, `GetOrderUseCase`, `CancelOrderUseCase`, `OrderPricingService`, `OrderAccessTokenService` (HMAC-SHA256 déterministe, seul `sha256` stocké dans `accessTokenHash`). Routes : `POST /orders` (201, `Idempotency-Key`), `GET /orders/:reference`, `POST /orders/:reference/payments`, `POST /orders/:reference/cancel` (token `x-order-access-token`). |
| `PaymentsModule` (CA) | Livré, à compléter | `initiatePayment` (appel PSP hors TX), webhooks HMAC + vérification API (`getTransaction`), idempotence `WebhookEvent`, non-rétrogradation `SUCCEEDED`, paiements tardifs (`LATE_PAYMENT_OUT_OF_STOCK` + remboursement unique), `PaymentsReconciliationService` (`@Cron(EVERY_MINUTE)` : paiements `INITIATED`/`PENDING` > 3 min + webhooks `FAILED` `nextRetryAt <= now`), `POST /dev/payments/:paymentId/simulate` (`fake` uniquement). |
| `TicketTypesModule` | Livré (inventaire seul) | `TicketInventoryAdapter` : réservation, confirmation, libération, vente tardive en SQL conditionnel atomique (`quantityReserved` inclus dans les gardes). **Aucune gestion HTTP** des tarifs/stocks. |
| `TicketsModule` | Livré, à compléter | Écoute Outbox `order.paid` → `issueForOrder` (idempotent, verrou `Order FOR UPDATE`, `qrTokenHash = sha256(rawToken)`, QR JSON `{ v: 1, code, token }` dans le PDF, stockage `tickets/<publicCode>.pdf`, émission `tickets.issued` dans la même TX). Routes : `GET /tickets/:publicCode` (infos non personnelles), `GET /tickets/:publicCode/pdf?token=...`. Méthode `verifyQrPayload` interne uniquement (pas de route, pas de check-in). |
| `NotificationsModule` | Partiel | Écoute `tickets.issued` (joint les PDF depuis `STORAGE_PORT` et envoie via `MAILER_PORT` → `DevMailerService` `.eml` base64 + `.html`). Handlers **no-op volontaires** sur `order.expired` et `order.cancelled`. |
| Infra technique | Livré | `OutboxService` / `OutboxWorker` (`FOR UPDATE SKIP LOCKED`, backoff max 60 s, `MAX_ATTEMPTS` → `FAILED`), advisory locks PostgreSQL pour le sweeper d'expiration, `/health` et `/ready` (Terminus). |

### 1.2 Modèles Prisma sans exposition fonctionnelle actuelle

- **Identité / auth** : `User` (`passwordHash`, `platformRole`, `status`), `AuthAccount` (`AuthProvider` = `GOOGLE` uniquement), `AuthSession` (`tokenHash`, `expiresAt`, `revokedAt`, `ipAddress`, `userAgent`), `AuthToken` (`EMAIL_VERIFICATION`, `PASSWORD_RESET`, `tokenHash`, `consumedAt`). Aucun endpoint d'authentification ; `Order.userId` n'est jamais rempli.
- **Organisateurs** : `Organizer` (`commissionRateBps`, `status`), `OrganizerMember` (`OWNER`, `ADMIN`, `STAFF`, `CHECKIN_AGENT`), `OrganizerInvitation` (`tokenHash` `VarChar(64)`). Seul `prisma/seed.ts` crée un organisateur.
- **Catalogue** : `Category`, gestion `Event` (`DRAFT`/`PUBLISHED`/`CANCELLED`/`COMPLETED`, `PUBLIC`/`PRIVATE`), gestion `TicketType`, gestion `PromoCode`. Aucun listing public d'événements, aucun back-office vendeur.
- **Check-in & finance avancée** : `CheckIn` (`ACCEPTED`, `ALREADY_USED`, `REJECTED`), `Payout` (`PENDING`/`PROCESSING`/`SUCCEEDED`/`FAILED`/`CANCELLED`), `AuditLog` (jamais écrit). `OrderStatus.PARTIALLY_REFUNDED` et `REFUNDED` ainsi que `PaymentStatus.PARTIALLY_REFUNDED` et `RefundStatus` complet ne sont pas pilotés par une logique métier de remboursement volontaire.

### 1.3 Trous et pièges concrets constatés dans le code existant

1. **Fenêtres de vente et visibilité non contrôlées au checkout** : `CreateOrderUseCase` vérifie `event.status === PUBLISHED`, `organizer.status === ACTIVE`, `tt.status === ACTIVE`, `minPerOrder`/`maxPerOrder`, mais **ni `salesStartAt` ni `salesEndAt`**, ni `event.endsAt`, ni `event.visibility` (`PRIVATE`).
2. **`totalAmount === 0` appelle le PSP** : après création, `CreateOrderUseCase` appelle toujours `payments.initiatePayment`, qui appelle `gateway.createCharge` même pour un montant nul (promo 100 %). Rappel métier : `FREE_MONEY` (`free_money` chez Bictorys) est **l'opérateur Free Sénégal** (Mobile Money payant comme Wave/OM), à ne pas confondre avec une commande gratuite.
3. **Codes promo non atomiques et compteur jamais mis à jour** : `PromoCode.redemptionsCount` n'est que lu (`isPromoUsable`), jamais incrémenté à la confirmation ni libéré à l'annulation/expiration. Deux commandes parallèles avec `maxRedemptions = 1` passent toutes les deux la vérification. Par ailleurs `PERCENTAGE` calcule `subtotal * discountValue / 100` (`discountValue` est un **pourcentage 1–100**, pas des basis points).
4. **Commission / frais non implémentés** : `OrderPricingService` force `fee = 0` ; `Organizer.commissionRateBps` n'est lu nulle part.
5. **Remboursements incomplets** : aucun endpoint de remboursement volontaire ; le webhook `refunded` (`payments.service.ts:556`) passe seulement `Payment.status = REFUNDED` sans mettre à jour `Refund` (`SUCCEEDED`, `providerRefundId`, `processedAt`), sans `Order` (`PARTIALLY_REFUNDED` / `REFUNDED`), sans `Ticket.status = REFUNDED`, sans ajustement de stock ni notification. Vérifier aussi l'implémentation réelle de `refund` dans `BictorysGateway`.
6. **Annulation non publiée dans l'Outbox** : `CancelOrderUseCase` n'émet **pas** `ORDER_CANCELLED_EVENT` (alors que `NotificationsService` s'y abonne avec un handler no-op). `order.expired` est émis (`payments.service.ts:680`) mais son handler email est vide.
7. **Règle Outbox stricte** : `OutboxWorker` (`outbox.worker.ts:125`) fait échouer puis `FAILED` tout message dont aucun handler n'est enregistré. **Règle obligatoire** : ne jamais émettre un nouveau type d'événement sans enregistrer son handler (`outbox.on(...)`) dans un module importé par `AppModule` et par le bootstrap de test.
8. **Billets / QR / PDF** :
   - `getTicketPdf` vérifie `qrTokenHash` mais **pas `Ticket.status`** : un billet annulé/remboursé reste téléchargeable.
   - Le PDF est téléchargé via `?token=<qrToken>` en query string → le secret du QR transite dans les URL (risque de fuite dans access logs / historique), et l'acheteur ne le connaît pas hors scan du QR.
   - `attendeeName` / `attendeeEmail` / `attendeePhone` du modèle `Ticket` restent `null` (le PDF imprime `buyerName`).
   - Le `rawToken` du QR n'existe que dans le PDF : impossible de reconstruire le même QR lors d'une régénération de PDF sans conserver l'image du QR à l'émission.
9. **Contraintes SQL mal mappées** : `GlobalExceptionFilter` mappe `23505`/`23503` mais pas `23514` (`check_violation` des `chk_*`) ni `23502` → une violation de CHECK produit un `500` au lieu d'un `409` propre.
10. **Identifiants non globaux / champs obligatoires** : `Event.slug` n'est unique que par `(organizerId, slug)` (`GET /events/:slug` global impossible sans migration). `CheckIn.ticketId` est obligatoire (non nullable) : un QR invalide sans billet trouvé ne peut pas être inséré dans `CheckIn`.

---

## 2. Socle transverse et conventions communes (s'appliquent à toutes les phases)

### 2.1 Architecture et dépendances entre modules

- **CA riche uniquement** sur `orders` et `payments` (entités, objets de valeur, ports de repositories/services d'inventaire, use-cases, presenters). Ailleurs : contrôleur fin (HTTP + validation Zod `@Body({ schema })`) → service applicatif simple → `PrismaService` / ports d'infrastructure → mapping DTO explicite (jamais de ligne Prisma brute ni de `passwordHash`/`tokenHash`/`qrTokenHash`/`accessTokenHash` renvoyé).
- **Pattern ports/adaptateurs déjà en place** (ex. `TicketInventoryPort` → `TicketInventoryAdapter` injecté dans `PaymentsService` avec `TransactionContext`) : à réutiliser pour les règles devant être **atomiques avec la transaction de commande/paiement** (stock, quotas promo, remboursements). Les effets secondaires non bloquants (emails, journalisations non critiques) passent par l'**Outbox**.
- **Pas de `@Global()`** sur les modules métiers ; exports limités au strict nécessaire ; aucune dépendance circulaire. Graphe cible :

```mermaid
graph TD
  ORG[OrganizersModule]
  AUTH[AuthModule]
  EVT[EventsModule]
  TT[TicketTypesModule - stock]
  ORD[OrdersModule - CA]
  PAY[PaymentsModule - CA]
  TIX[TicketsModule - billets et check-in]
  PAYOUT[PayoutsModule]
  NOTIF[NotificationsModule]
  INFRA[Database / Redis / Outbox / Storage / PaymentGateway / Audit]

  AUTH --> ORG
  ORD --> TT
  ORD --> PAY
  PAY --> TT
  EVT --> ORG
  EVT --> ORD
  TIX --> ORG
  TIX --> ORD
  PAYOUT --> ORG
  NOTIF --> INFRA
  ORG --> INFRA
  EVT --> INFRA
  TIX --> INFRA
  PAYOUT --> INFRA
  INFRA --> PAY
```

*(Le graphe réel complet sera reporté dans `docs/architecture.md` à chaque jalon, sans cycle `Orders ↔ Events` : `CreateOrderUseCase` lit déjà `Event` via Prisma sans importer de module catalogue ; `EventsModule` peut donc appeler un service exporté d'`OrdersModule` dans un seul sens.)*

### 2.2 Migrations et données de test

- **Jamais `prisma db push`** : les CHECK `chk_*` et index partiels n'existent que dans `migration.sql`.
- Toute évolution de schéma se fait par `prisma migrate dev` puis édition manuelle du `migration.sql` généré pour ajouter index partiels / CHECK, appliquée via `prisma migrate deploy`. `test/integration/global-setup.ts` rejoue déjà ces migrations sur `eventflow_test`.
- `prisma/seed.ts` reste idempotent (`upsert`) et ne doit contenir aucun mot de passe réel hors compte de démo local explicite.

### 2.3 Compatibilité Jest 30 CJS / Nest 12 ESM (à ne jamais casser)

- Conserver `module: 'commonjs'` et le post-traitement dans `test/jest-transformer.cjs`.
- Les 3 fichiers de config déclarent **séparément** `transformIgnorePatterns` : `jest.config.ts`, `test/jest-integration.json`, `test/e2e/jest-e2e.json`. Tout nouveau package ESM-only installé en runtime (ex. `jose`, `oauth4webapi` si utilisés pour OIDC, dépendances ESM de mail/storage) doit être ajouté à l'exception `(?!(?:@nestjs|...))` **dans les trois fichiers**.

### 2.4 Commandes de validation obligatoires (Definition of Done par phase)

```bash
npx tsc --noEmit -p tsconfig.json
npm run build
npm run lint
npm test -- --runInBand
npm run test:integration
npm run test:e2e
```

Prérequis d'exécution : **PostgreSQL local actif et Redis 7 démarré** (`docker compose up -d redis`, Docker Desktop lancé) — `npm run test:e2e` teste `GET /ready` qui vérifie à la fois `SELECT 1` PostgreSQL et `redis.ping()` (renvoie 503 si Redis est arrêté, par conception).

Plus : mise à jour de `README.md` et `docs/architecture.md`, `.env.example` synchronisé avec `env.validation.ts` (aucun secret réel), scan de fuite de secrets avant tout commit.

---

## 3. Phase 0 — Finalisation du cœur transactionnel (prioritaire) — **LIVRÉE (jalon M1)**

> **Statut : implémentée et validée.** Migration `20261228213000_m1_core_finishing` (`Order.commissionAmount` + `chk_order_commission_amount`, table `RefundTicket` + FK + `@@unique([refundId, ticketId])` + index unique partiel `ON "RefundTicket"("ticketId") WHERE "releasedAt" IS NULL` + `chk_refund_ticket_amount`).
> Les 6 gates de §2.4 passent au vert : `tsc --noEmit`, `npm run build`, `npm run lint` (0 warning), `npm test -- --runInBand` (9 suites / 37 tests), `npm run test:integration` (8 suites / 38 tests sur `eventflow_test`, concurrence réelle PostgreSQL), `npm run test:e2e` (4 tests, Redis actif).
> **Aucune route HTTP de remboursement n'est exposée en Phase 0** (uniquement `PaymentsService.requestRefund` + tests ; routes protégées par rôle en Phase 2).

**Objectif** : rendre la chaîne achat → paiement → remboursement → billets → notification complète et juste en concurrence, **avant** d'ajouter l'authentification et les modules de back-office.
**Sécurité** : aucun nouvel endpoint de remboursement n'est exposé en HTTP dans cette phase (le service métier est implémenté et testé ici ; sa route protégée par rôle est câblée en Phase 2).

### 3.1 Garde-fous de vente dans `CreateOrderUseCase` (`orders`, CA)

- Fichiers : `create-order.use-case.ts`, `src/modules/orders/domain/exceptions/`, presenter DTO si nécessaire.
- Ajouter les vérifications dans la transaction de création (après lecture `Event` et `TicketType` existants) :
  - `tt.salesStartAt && tt.salesStartAt > now` → `TICKET_SALES_NOT_STARTED` (409 ou 422 cohérent avec `TicketTypeUnavailableException`, recommander 409 `ConflictException` métier via `DomainException`).
  - `tt.salesEndAt && tt.salesEndAt <= now` → `TICKET_SALES_ENDED`.
  - `event.endsAt <= now` → `EVENT_ALREADY_ENDED`.
  - `event.visibility === EventVisibility.PRIVATE` → `EVENT_NOT_PUBLIC` sur l'endpoint public (prévoir plus tard un lien d'invitation signé si le produit le demande).
- **Implémenté** : codes d'erreur `DomainException` HTTP **409** exacts : `TICKET_SALES_NOT_STARTED`, `TICKET_SALES_ENDED`, `EVENT_ALREADY_ENDED`, `EVENT_NOT_PUBLIC` (`order-sale.exception.ts`). Vérifications effectuées dans la TX de création après lecture `Event` et `TicketType`.
- Hygiène stock : `syncTicketTypeSaleStatus` (`src/modules/ticket-types/ticket-status-sync.util.ts`) synchronise `TicketType.status` entre `ACTIVE` et `SOLD_OUT` selon `quantityTotal - quantitySold - quantityReserved` après réservation, confirmation, libération et remise en vente, **sans jamais réactiver ni modifier un type `INACTIVE`**.
- **Convention `SOLD_OUT` vs stock épuisé** : `CreateOrderUseCase` et `TicketInventoryAdapter.reserveStock` admettent les types `ACTIVE` **et `SOLD_OUT`** afin qu'une course sur un type qui s'épuise renvoie uniformément `INSUFFICIENT_STOCK` (409) depuis le SQL conditionnel atomique ; `INACTIVE` renvoie `TICKET_TYPE_UNAVAILABLE` (409).

### 3.2 Commandes à montant nul (promo 100 %, billets à 0 XOF) sans appel PSP

- **Dans `payments` (CA)** : factoriser la confirmation d'une commande (aujourd'hui logée dans `promotePaymentToSucceeded` / branche `succeeded` du webhook) en une méthode transactionnelle interne réutilisable, et ajouter `PaymentsService.completeZeroAmountOrder({ orderId })` :
  1. Verrou `SELECT ... FROM "Order" WHERE id = $1 FOR UPDATE` + relecture de la commande.
  2. Si `status === PAID` → succès idempotent sans effet. Si `status !== PENDING_PAYMENT` ou `expiresAt <= now` → conflit métier existant.
  3. Vérifier `totalAmount === 0` (sinon `ORDER_TOTAL_NOT_ZERO` → ne jamais appeler cette voie pour un montant > 0).
  4. `inventory.confirmReservation(tx, stockItems)`, créer `Payment` (`method = FREE_MONEY` uniquement ici en tant que marqueur interne « paiement à 0 », ou conserver la méthode demandée avec `amount = 0` — recommander `method` demandée conservée et `status = SUCCEEDED`, `amount = 0`, `paidAt = now` afin de ne pas confondre Free Money opérateur et gratuité ; choisir une convention et la documenter, recommandation : **conserver `input.method` demandée et `amount = 0`**, `idempotencyKey` stable dérivé de `zero:${orderId}`).
  5. `Order.status = PAID`, `paidAt = now`, expiration des autres paiements ouverts, quota promo consommé (3.3), `outbox.enqueue` de `ORDER_PAID_EVENT` (`deduplicationKey: 'order.paid:' + orderId`) dans la même TX.
- **Dans `orders`** : dans `CreateOrderUseCase` (après commit) et dans `OrdersController.initiatePayment`, si `order.totalAmount === 0` appeler `completeZeroAmountOrder` au lieu de `initiatePayment`. `initiatePayment` lui-même refuse tout appel Bictorys avec `amount <= 0` (dernière ligne de défense).
- **Convention retenue et implémentée** : `method` demandée conservée (`input.method ?? null`), `status = SUCCEEDED`, `amount = 0`, `providerTransactionId = null`, `idempotencyKey = 'zero:' + orderId`. `completeZeroAmountOrderInTx` est appelé dans `completeZeroAmountOrder` puis, hors TX, `outboxWorker.drain(50)` est exécuté de façon synchrone si `gateway.driver === 'fake'`. Si la commande est déjà `PAID`, succès idempotent retournant le `Payment` 0 XOF existant **sans** reconfirmer le stock ni toucher le quota promo.
- `initiatePayment` route `totalAmount === 0` vers `completeZeroAmountOrderInTx` **avant** les gardes `PENDING_PAYMENT`/`isExpired` et ne fait jamais de `createCharge` pour un montant `<= 0`. `OrdersController.initiatePayment` accepte aussi une commande gratuite déjà `PAID` (`totalAmount === 0`) et renvoie la vue à jour.
- **Replays concurrents à 0 XOF** : `CreateOrderUseCase.ensureZeroAmountCompleted` appelle `completeZeroAmountOrder` non seulement quand la commande trouvée est `PENDING_PAYMENT`, mais aussi quand elle est déjà `PAID` avec `totalAmount === 0`. Ainsi tout replay concurrent d'une création à 0 XOF draine l'Outbox fake (coalescé par `OutboxWorker`) et relit la vue **après** l'émission des billets : les 20 requêtes parallèles reçoivent toutes `201` `PAID` avec la liste `tickets` complète, 1 seul `Payment` `zero:<orderId>`, 0 `createCharge` et 1 seul email.

### 3.3 Quotas de codes promo cohérents en concurrence

- **Modèle retenu (recommandé)** : le quota promo est **réservé à la création de commande** et **libéré uniquement si la commande `PENDING_PAYMENT` expire ou est annulée** (symétrique à `quantityReserved` du stock).
- **Création (`CreateOrderUseCase`)** : contrôle et réservation SQL atomique via le port `PROMO_CODE_INVENTORY_PORT` (`src/modules/orders/application/ports/promo-code-inventory.port.ts`, injecté dans `OrdersModule`/`PaymentsModule` vers `PrismaPromoCodeInventoryAdapter`) :
  - `reserveRedemption(tx, { promoCodeId, code, now })` : incrément conditionnel `redemptionsCount + 1` gardé par `isActive`, fenêtre `startsAt`/`endsAt` et `maxRedemptions` (et `"code" = UPPER(code)` normalisé en amont), `count === 0` → `PromoCodeUnavailableException` (**409 `PROMO_CODE_UNAVAILABLE`**, rollback de la TX de stock).
  - `releaseRedemption(tx, promoCodeId)` : `"redemptionsCount" = GREATEST(0, "redemptionsCount" - 1)`.
  - `PromoDiscountType` en base : `PERCENTAGE` (`discountValue` = pourcentage 1 à 100 ; `100` ⇒ remise = sous-total ⇒ `totalAmount = 0`) et **`FIXED_AMOUNT`** (montant fixe en XOF, plafonné à `subtotalAmount` ; l'enum Prisma ne s'appelle pas `FIXED`).
- **Libération idempotente sans nouvelle colonne** : les transitions `PENDING_PAYMENT → EXPIRED` (sweeper d'expiration dans `PaymentsService`) et `PENDING_PAYMENT → CANCELLED` (`CancelOrderUseCase`) s'exécutent sous `Order FOR UPDATE` et passent par un `UPDATE "Order" SET status = ... WHERE id = ... AND status = 'PENDING_PAYMENT'`. Ne libérer (`UPDATE "PromoCode" SET "redemptionsCount" = GREATEST(0, "redemptionsCount" - 1) WHERE id = ...`) que si `promoCodeId` non nul **et** que cette transition unique a eu lieu (un état `EXPIRED`/`CANCELLED` terminal ne libère jamais une seconde fois). Un `PAID` ne libère jamais le quota.
- **Tests de concurrence sur `eventflow_test`** :
  - `maxRedemptions = 10` avec 50 `POST /orders` parallèles sur des acheteurs/emails distincts → exactement 10 commandes créées avec la remise, 40 refusées `PROMO_CODE_UNAVAILABLE`, `redemptionsCount = 10` exact.
  - Annulation concurrente (10 requêtes `POST /orders/:reference/cancel` parallèles sur une commande à promo) → 1 seule libération de quota (`redemptionsCount` décrémenté d'exactement 1).
  - Expiration concurrente sous advisory lock → 1 seule libération.

### 3.4 Commission organisateur et frais

- **Sémantique recommandée** : `Organizer.commissionRateBps` (0 à 10 000) est la commission de la plateforme **prélevée sur le montant encaissé et déduite du reversement (`Payout`)** ; `Order.feeAmount` reste réservé à d'éventuels frais de service facturés à l'acheteur (0 tant qu'aucune règle de frais acheteur n'est activée, pour ne pas modifier les prix publics en cours).
- **Snapshot anti-rétroactivité** : ajouter par migration additive une colonne `Order.commissionAmount Int @default(0)` (montant de commission figé en XOF au moment de la commande : `Math.floor(subtotalNet * commissionRateBps / 10000)` — préciser la base : sur `subtotalAmount - discountAmount` recommandé) ou `commissionRateBpsSnapshot` (préférer `commissionAmount` calculé côté serveur pour des `Payout` simples et exacts). Inclure `commissionAmount` dans le domaine `OrderEntity`, le repository, `OrderPresenter` (visible de l'organisateur, éventuellement masqué ou affiché explicitement à l'acheteur selon le choix produit).
- **Implémenté** : `OrderPricingService` lit `commissionRateBps` sur `event.organizer.commissionRateBps` (clampé `Math.trunc(bps)` dans `[0, 10000]`) et calcule `commissionAmount = Math.floor(((subtotalAmount - discountAmount) * bps) / 10000)`, `feeAmount = 0`, `totalAmount` inchangé. `Order.commissionAmount` (défaut `0`, contrainte `chk_order_commission_amount >= 0`) est mappé sur `OrderEntity`, le repository et exposé dans `OrderPresenter` / `order-response.dto.ts`.

### 3.5 Moteur complet de remboursements (`payments`, CA)

- **Prérequis PSP (vérifié et implémenté)** :
  - **API réelle Bictorys** : `PUT /transactions/{transactionId}/refund` **sans corps (body)**, répond **`202 Accepted` asynchrone** et effectue côté PSP un remboursement **complet** de la transaction. Il n'y a **pas d'en-tête d'idempotence natif** côté Bictorys : `BictorysGateway.refund` retourne donc toujours `'pending'` (avec `providerRefundId` déterministe dérivé de `idempotencyKey`/`transactionId`), et le passage à `SUCCEEDED` n'a lieu qu'après preuve serveur-à-serveur (`webhook refunded` ou réconciliation `getRefund` → `getTransaction` contrôlant `raw.refundedAmount` / `refundedAt` / statut `refunded`).
  - `FakePaymentGateway` : `refund` simule `succeeded` ou `pending` (`setRefundOutcome`), mémorise par `idempotencyKey` (`completeRefund(key, outcome)` fait passer un remboursement `pending` à `succeeded`/`failed`), `getRefund(input)` s'indexe sur `input.idempotencyKey`, et `simulateManualRefund(txId, montantCumul)` simule un remboursement manuel sur le dashboard Bictorys (met à jour `refundedAmount` et passe la transaction à `refunded` lorsque le cumul atteint `amount`).
  - `PaymentProviderException(message, { isRetryable })` porte `isRetryable` (`false` par défaut), `code` et `status`.

- **Méthode métier implémentée : `PaymentsService.requestRefund` (Phase 0 : service uniquement, sans route HTTP)** :
  - Entrée : `{ orderId, ticketIds: string[], reason: string (1..500), idempotencyKey: string, createdByUserId?: string | null, allowCheckedIn?: boolean, restock?: boolean }`. Validation préalable (`BadRequestException` 400 `VALIDATION_ERROR`) : `reason` trimée de 1 à 500 caractères, `idempotencyKey` non vide ≤ 200 caractères, `ticketIds` dédupliqués et triés non vides.
  - **Allocation exacte et indépendante du lot** (`allocateRefundShares` dans `src/modules/payments/refund-allocation.ts`) : billets de la commande triés par `id` croissant, part fixe `share_i = floor(cum_{i+1} * netBase / subtotal) - floor(cum_i * netBase / subtotal)` sur `netBase = subtotalAmount - discountAmount` (`cum_i` = cumul des `unitPrice` avant le billet `i` dans **toute** la commande). Conséquences : somme sur tous les billets = `netBase` au XOF près, rembourser `[t1]` puis `[t2]` donne exactement les mêmes montants que `[t1, t2]`. Si la somme du lot dépasse `budgetRemaining`, `budgetRemaining` est redistribué par la même méthode cumulative plafonnée (`somme == budgetRemaining`, chaque part `<= share_i`).
  - Clé interne déterministe et bornée : `internalKey = 'rfd:' + orderId.slice(0, 8) + ':' + sha256(rawKey).slice(0, 32)` (la clé brute n'est jamais stockée en clair).
  - **Ordre exact des gardes** : `fastExisting` par `internalKey` hors TX (replay immédiat) → TX courte sous `Order FOR UPDATE` :
    1. `existingInTx` par `internalKey` recherché **avant tout** → retourne `{ refundId, callGateway: false }` (idempotence stricte même si l'état de la commande a changé depuis) ;
    2. `Payment` `SUCCEEDED` ou `PARTIALLY_REFUNDED` avec `amount > 0` et `providerTransactionId` non nul, sinon `PaymentNotRefundableException` (`PAYMENT_NOT_REFUNDABLE`, 409) — un `Payment` déjà `REFUNDED` (ou une commande gratuite `amount = 0`) lève donc `PAYMENT_NOT_REFUNDABLE` ;
    3. budget `payment.amount - sum(Refund.amount où status IN (INITIATED, PENDING, SUCCEEDED))` `> 0`, sinon `RefundAmountExhaustedException` (`REFUND_AMOUNT_EXHAUSTED`, 409) — **avant** la vérification des billets (un `Refund` `INITIATED` qui consomme tout le budget déclenche `REFUND_AMOUNT_EXHAUSTED` sur une nouvelle tentative) ;
    4. verrou `Ticket ... FOR UPDATE` triés par `id`, puis pour chaque billet : absent ou hors commande → 404 `TICKET_NOT_FOUND` ; statut non éligible (`ACTIVE`, ou `CHECKED_IN` seulement si `allowCheckedIn: true`) ou déjà lié à un `RefundTicket` avec `releasedAt IS NULL` → `TicketNotRefundableException` (`TICKET_NOT_REFUNDABLE`, 409).
  - Insertion `Refund` (`INITIATED`, `idempotencyKey = internalKey`, `createdByUserId` nullable) + lignes `RefundTicket` dans la TX. La contrainte unique partielle `WHERE "releasedAt" IS NULL` sur `"ticketId"` garantit en base l'unicité d'un remboursement actif/abouti par billet même en cas de course inter-processus ; un `P2002`/`23505` attrapé en dehors de la TX (`extractSqlOrPrismaCode`) recharge le `Refund` existant par `internalKey`.
  - **Idempotence concurrente du même `idempotencyKey` — coalescence des appels PSP** : Bictorys ne garantissant pas l'idempotence de `refund`, on ne rappelle jamais `gateway.refund` en parallèle depuis plusieurs threads et on ne renvoie pas un `INITIATED` transitoire à certains appelants pendant que d'autres reçoivent `SUCCEEDED`.
    - Map intra-process `inFlightRefundGatewayCalls: Map<string, Promise<void>>` sur `PaymentsService` (clé `refund.id`), enregistrée **synchroniquement avant tout `await`** via `Promise.resolve().then(...)` et retirée en `.finally` uniquement **après** `applyRefundSucceededInTx` (ou `PENDING`/`FAILED`) et le drain Outbox fake.
    - Le créateur (`callGateway: true`) attend son propre `runCoalescedRefundGatewayCall` puis relit une fois le `Refund` (sans polling de 5 s, pour retourner immédiatement `INITIATED` après un timeout retryable).
    - Tous les replays (`fastExisting`, `existingInTx` avec `callGateway: false`, rattrapage `P2002`) appellent `awaitConcurrentRefund(refundId, true)` : attendent la promesse locale `inFlight` si présente puis relisent en base ; si le `Refund` est encore `INITIATED` (créateur dans un autre processus), interrogent la base par pas de 100 ms jusqu'à ~5 s maximum.
  - **Traitement de la réponse `gateway.refund` (hors TX, dans `executeGatewayRefund`)** : appelé avec l'`idempotencyKey` du `Refund` (`refund.idempotencyKey` stocké en base = `internalKey`).
    - `'succeeded'` → `applyRefundSucceededInTx(tx, refundId, result.providerRefundId, { restock })` + `outboxWorker.drain(50)` hors TX si `driver === 'fake'`.
    - `'pending'` → `updateMany` gardé `INITIATED` → `PENDING` avec `providerRefundId`.
    - `PaymentProviderException` non retryable (`!error.isRetryable`) → `markRefundFailed` (`Order FOR UPDATE`, `updateMany` gardé `INITIATED | PENDING` → `FAILED` avec `failureMessage` tronqué à 500 caractères, `RefundTicket.releasedAt = now`, **`Ticket.status` reste `ACTIVE`** donc le billet peut être retenté plus tard).
    - Erreur retryable (ou erreur réseau non classée non-retryable) → `Refund` reste `INITIATED` pour la réconciliation de fond.
    - Dans tous les cas d'échec PSP : `logger.warn` et retour du `Refund` relu en base (jamais de `rethrow` de l'exception PSP).

- **Point unique d'application du succès `applyRefundSucceededInTx(tx, refundId, providerRefundId?, options?)`** (implémenté, appelé par le retour synchrone, `reconcileRefund` et les webhooks/réconciliations PSP) :
  - Verrou `Order FOR UPDATE`, réentrance stricte (`if (refund.status === SUCCEEDED) return` **et** `updateMany` gardé `INITIATED | PENDING` dont `count !== 1` stoppe l'application) : rejouer un webhook ou un retour PSP 10 fois ne produit **exactement qu'un seul effet**.
  - Avec des `RefundTicket` actifs (`releasedAt IS NULL`) : verrouille les billets triés par `id`, passe les billets `ACTIVE`/`CHECKED_IN` à `REFUNDED` (`updateMany` gardé).
  - Stock : `restockRefunded` dans `TicketInventoryAdapter` décrémente `quantitySold` par `GREATEST(0, quantitySold - qty)` en agrégeant par `ticketTypeId` trié croissant. `shouldRestock = options.restock ?? (event.status !== CANCELLED && event.endsAt > now)` — donc pas de remise en vente si événement `CANCELLED`, événement terminé (`endsAt <= now`) ou `restock: false` explicite.
  - Totaux `Refund` `SUCCEEDED` du `Payment` : `sum >= payment.amount` → `PaymentStatus.REFUNDED` ; sinon `PaymentStatus.PARTIALLY_REFUNDED` (`updateMany` gardé `SUCCEEDED | PARTIALLY_REFUNDED`).
  - Statut `Order` : `REFUNDED` si tous les billets sont `REFUNDED` (ou somme remboursée `>= totalAmount`), sinon `PARTIALLY_REFUNDED` (jamais rétrogradé d'un statut terminal).
  - Si `refund.refundTickets.length === 0` (cas d'un remboursement automatique de **paiement tardif hors stock** sur commande restée `EXPIRED`, ou aucun billet candidat restant) : `Refund` passe bien à `SUCCEEDED` mais on ne touche **ni aux billets, ni au statut du `Payment`/`Order`**.
  - Dans tous les cas de transition effective vers `SUCCEEDED` : **un seul** événement Outbox `refund.succeeded` (`deduplicationKey: 'refund.succeeded:' + refundId`, payload `{ refundId, orderId }`) et **un seul** `AuditLog` `action = 'REFUND_SUCCEEDED'` dans la même TX (aucun `AuditLog` ne contient de token en clair).

- **Webhook `refunded` / synchronisation PSP manuelle (`syncRefundsWithProviderInTx`) — implémenté** :
  - `processWebhookEvent` branche sur le statut de **`gateway.getTransaction(txId)`** (vérification serveur-à-serveur, jamais sur `payload.status` seul), en contrôlant `currency`, `grossAmount >= payment.amount >= order.totalAmount` (où `grossAmount` intègre les frais marchands) et `merchantReference === payment.id` pour les succès.
  - Pour un remboursement PSP (statut API `refunded` ou `raw.refundedAmount > 0`) sur un `Payment` `SUCCEEDED`/`PARTIALLY_REFUNDED`/`REFUNDED` (hors ceux statuts, le webhook est marqué traité avec outcome `REFUND_IGNORED` sans modifier la commande) : appelle `syncRefundsWithProviderInTx`.
  - Séquence dans la TX sous `Order FOR UPDATE` : (a) applique d'abord tous les `Refund` ouverts locaux (`INITIATED`/`PENDING` triés par `createdAt, id`) via `applyRefundSucceededInTx` ; (b) calcule `unreflectedAmount = max(0, min(remainingBudget, floor(pspRefundedTotal) - totalSucceeded))` où `pspRefundedTotal = raw.refundedAmount` (donc `0` lorsque `FakePaymentGateway.simulateOutcome` rapporte seulement l'état local déjà comptabilisé) ; (c) si `unreflectedAmount > 0` (remboursement fait manuellement sur le dashboard Bictorys), calcule les parts fixes non plafonnées `fixedShares` de tous les billets (`budgetRemaining = max(1, subtotal - discount)`), sélectionne le **préfixe minimal** de billets candidats (`ACTIVE`/`CHECKED_IN` sans `RefundTicket` actif, triés par `id`) couvrant `unreflectedAmount` pour ne jamais invalider plus de billets que nécessaire, puis `allocateRefundShares` plafonné à `unreflectedAmount` sur ce préfixe. Crée un `Refund` de réconciliation (`status` initial `INITIATED`, `reason` explicite « Remboursement effectué directement auprès du fournisseur de paiement (PSP) ») avec `idempotencyKey = 'psp-refund:' + payment.id + ':' + sha256((webhookEventId ?? detailsTxId) + ':' + floor(pspRefundedTotal)).slice(0, 32)`, log `warn` et applique immédiatement via `applyRefundSucceededInTx`. L'idempotence des rejeux (même webhook rejoué avec `externalEventId` distinct, ou webhook `succeeded` portant déjà `raw.refundedAmount`) est garantie d'abord par le calcul du **budget non reflété** (`totalSucceeded` local ayant augmenté, `unreflectedAmount` retombe à `0` dès l'application suivante), et secondairement par la contrainte unique sur `idempotencyKey`.

- **Non-rétrogradation étendue — implémentée** : sur `order.status` local `PAID` et `details.status === 'succeeded'` avec `raw.refundedAmount > 0`, synchronisation PSP d'abord puis relecture `freshOrder` et `promotePaymentToSucceeded` appelé **uniquement si `freshOrder.status === PAID`**. Sur une commande localement `PARTIALLY_REFUNDED` ou `REFUNDED`, un webhook `succeeded` tardif retourne `ORDER_NOT_CREDITABLE` sans rétrograder `Order` ni `Payment` (`PARTIALLY_REFUNDED` inclus dans les gardes de promotion de `Payment`). `initiatePayment` refuse les commandes non `PENDING_PAYMENT` (hors cas 0 XOF déjà `PAID`). `reconcilePayment` retourne `false` sans effet sur un `Payment` `SUCCEEDED`/`PARTIALLY_REFUNDED`/`REFUNDED`.

- **Réconciliation des remboursements — implémentée** : `PaymentsReconciliationService.reconcileNow()` (cron chaque minute hors `NODE_ENV=test`) traite les `Payment` `INITIATED`/`PENDING` de plus de 3 min, les `Refund` `PENDING` (tous) et `INITIATED` de plus de 3 min (lots de 20, `providerTransactionId` non nul), puis les `WebhookEvent` `FAILED` (`secretVerified`, `attempts < 20`, `nextRetryAt <= now`), et retourne `{ paymentsChecked, refundsChecked, webhooksRetried }`. `PaymentsService.reconcileRefund(refundId)` accepte uniquement les `Refund` `PENDING` et `INITIATED` avec `payment.providerTransactionId` non nul, et interroge le PSP hors TX via `gateway.getRefund({ paymentId, providerTransactionId, amount, currency, reason, idempotencyKey: refund.idempotencyKey })` si `getRefund` existe (sinon repli sur `gateway.getTransaction`, `'refunded'` → `succeeded`, autre statut → `pending`). Toute exception réseau/PSP est interceptée (`catch`) → retourne `false` sans modifier le `Refund`. Ensuite : `succeeded` → `applyRefundSucceededInTx` (+ drain Outbox fake) et retourne `true` ; `failed` → `markRefundFailed(refund.id, ...)` (`RefundTicket.releasedAt` libéré, billets non touchés) et retourne son booléen de transition ; sinon (`pending`) passe `INITIATED` à `PENDING` via `updateMany` gardé et retourne `false`.

### 3.6 Annulation, expiration, PDF et erreurs SQL (quick wins socle)

- **`CancelOrderUseCase` — déjà émis et préservé** : `ORDER_CANCELLED_EVENT` (`order.cancelled`) est bien publié dans `OutboxEvent` dans la TX d'annulation (`deduplicationKey: 'order.cancelled:' + order.id`, payload `{ orderId, reference }` — aucun secret), uniquement lorsque le `updateMany` gardé `PENDING_PAYMENT → CANCELLED` affecte exactement 1 ligne (`count === 1`), dans la même TX que la libération du stock (`releaseReservation`) et la libération du quota promo (`promoCodeId` non nul). `ExpireOrderUseCase` et le sweeper d'expiration appliquent la même règle `count === 1` pour `PENDING_PAYMENT → EXPIRED` (libération stock + promo, émission `order.expired` une seule fois ; un `PAID` ne libère jamais le quota promo).
- **`NotificationsService` — 4 handlers réels enregistrés (règle Outbox §1.3.7 respectée)** : `tickets.issued`, `order.expired`, `order.cancelled` et `refund.succeeded` ont chacun leur `outbox.on(...)` dans `NotificationsService.onModuleInit` → **0 `OutboxEvent` `FAILED`**. Emails en français construits avec `escapeHtml` sur toutes les données interpolées et `formatMoney` (`10 000 XOF`) :
  - `tickets.issued` : confirmation d'achat (`Merci pour votre achat`, référence, liste des codes billets) avec **pièces jointes PDF uniquement ici** (lues via `STORAGE_PORT`, `${publicCode}.pdf`).
  - `order.cancelled` : commande `annulée`, référence et montant, explication de la libération du stock, **sans PJ**.
  - `order.expired` : `expiration` de la commande, référence et montant, explication de la libération du stock, **sans PJ**.
  - `refund.succeeded` : confirmation de `remboursement` (montant du remboursement, référence commande, mention `Wave, Orange Money ou Free Money` pour le recrédit Mobile Money), **sans PJ**.
  - **Convention `MailMessage` (`mailer.port.ts`)** : `{ to, subject, html, attachments?: MailAttachment[] }` — le port **n'a pas** de champ `text` (seule la partie HTML est produite, en contenu de sécurité `escapeHtml`). `DevMailerService` écrit deux fichiers par message dans `<STORAGE_DIR>/emails/` : `<base>.html` (HTML brut prévisualisable) et `<base>.eml` (MIME RFC 5322 `multipart/mixed`, en-tête `To: <email>` en clair, `Subject` encodé RFC 2047 `=?UTF-8?B?...?=` si non-ASCII et protégé contre les sauts de ligne, partie HTML en base64, et uniquement quand il y a des PJ des parties `Content-Type: application/pdf; name="..."` / `filename="..."` en base64).
- **PDF et tokens — implémenté** :
  - `TicketsService.getTicketPdf` (`GET /api/v1/tickets/:publicCode/pdf?token=...`, ancienne route conservée) : `401` si token absent ou `sha256(token) !== qrTokenHash` (`timingSafeEqual`), puis `409 TICKET_NOT_VALID` si `Ticket.status` n'est ni `ACTIVE` ni `CHECKED_IN` (donc refusé après remboursement ou annulation). Réponse `200` `application/pdf`, `Content-Disposition: inline; filename="<publicCode>.pdf"`, `Cache-Control: private, no-store`, `StreamableFile` (`@Res({ passthrough: true })` placé avant les paramètres optionnels).
  - Nouvelle route `GET /api/v1/orders/:reference/tickets/:publicCode/pdf` : protégée par header `x-order-access-token` via `GetOrderUseCase.assertOwnershipAndGetEntity` (`401` `OrderAccessDeniedException` code `ORDER_ACCESS_DENIED` si manquant/invalide, `404` `ORDER_NOT_FOUND` si référence inconnue), puis `getOrderTicketPdf` vérifie que le billet appartient à cette commande (`404 TICKET_NOT_FOUND` sinon — pas de fuite cross-commande), exige `ACTIVE` ou `CHECKED_IN` (`409 TICKET_NOT_VALID`), et sert le même PDF avec les mêmes en-têtes `private, no-store` sans exposer `qrToken` dans l'URL.
  - **Redaction `?token=` déjà en place** : `HttpLoggingInterceptor` et `GlobalExceptionFilter` utilisent `originalUrl.split('?')[0]` (le chemin loggué/rendu dans `path` ne contient jamais la query string ni `token=`), et le `ConsoleLogger` JSON applique sa liste `redact` aux clés sensibles.
  - Le PNG du QR est sauvegardé à l'émission sous `tickets/<publicCode>.qr.png` à côté de `tickets/<publicCode>.pdf` (permettra la régénération du PDF en Phase 4 après changement d'`attendeeName` sans régénérer `qrTokenHash`).
- **`GlobalExceptionFilter` et extraction SQLSTATE Prisma 7 — implémenté et testé sur vraies erreurs PostgreSQL 17** :
  - **Piège Prisma 7 + `@prisma/adapter-pg` constaté en exécution réelle** : une erreur SQL brute (`$executeRaw` ou requête générée) remonte souvent en `PrismaClientKnownRequestError` avec `code: 'P2010'` (parfois `P2002` pour un `23505`), et le SQLSTATE réel est imbriqué dans **`meta.driverAdapterError.cause`** : `cause.originalCode = '23514'` (avec aussi `cause.code = '23514'`) pour un CHECK, mais uniquement `cause.originalCode = '23502'` (NOT NULL) ou `cause.originalCode = '23505'` (unique) **sans** propriété `code` sur `cause` dans certains cas. De plus, `'P2010'`/`'P2002'` ont **5 caractères alphanumériques majuscules** et matchent donc une regex SQLSTATE naïve `/^[0-9A-Z]{5}$/` s'il n'est pas testé `^P\d{4}$` en premier !
  - Utilitaire dédié **`extractSqlOrPrismaCode(exception)`** (`src/shared/utils/sql-error.util.ts`, aussi utilisé par le `catch` `P2002`/`23505` de `requestRefund`) : parcours en **largeur (BFS)** sur les clés `meta`, `driverAdapterError`, `cause`, `originalError` (profondeur ≤ 8, ensemble `Set` anti-cycle), inspecte `originalCode` puis `code` à chaque nœud en classant **`PRISMA_CODE_RE` (`/^P\d{4}$/`) avant `SQLSTATE_RE` (`/^[0-9A-Z]{5}$/`)**. Renvoie immédiatement le premier SQLSTATE trouvé, sinon le premier code Prisma `P\d{4}` rencontré (`fallbackPrismaCode`).
  - Mapping HTTP (sans jamais exposer stack trace, requête SQL, nom de colonne/contrainte ou query string au client) :
    - `23514` (`check_violation`) → **409 `BUSINESS_RULE_CONFLICT`** (« Cette opération viole une règle de cohérence métier. » ; détail SQL conservé uniquement dans le log serveur `logger.warn`).
    - `23502` (`not_null_violation`) → **400 `VALIDATION_ERROR`** (« Certaines informations obligatoires sont manquantes. », aucun nom de colonne ; `logger.warn` interne).
    - `P2034`, `40001`, `40P01` → **409 `CONCURRENCY_CONFLICT`**.
    - `P2002`, `P2003`, `P2004`, `23505`, `23503` → **409 `RESOURCE_CONFLICT`**.
    - `P2025` → **404 `RESOURCE_NOT_FOUND`** ; `P1001`, `P1002`, `P2024`, `57P03` → **503 `DATABASE_UNAVAILABLE`**.
    - Tout autre SQLSTATE non listé (ex. `42P01` table inexistante, `22P02` texte invalide) → **500 `INTERNAL_SERVER_ERROR`** générique (pas de faux 409 métier sur une erreur d'infrastructure).

**Livrables & tests Phase 0** : toutes les tâches ci-dessus + tests unitaires (`OrderPricingService`, quota promo, allocation de remboursement, filtre SQLSTATE) + suites `test/integration` supplémentaires (commande gratuite en 20 requêtes parallèles → 1 commande `PAID`, 0 appel `createCharge` espionné, billets émis une seule fois ; remboursements partiels concurrents de billets sur une commande de 5 billets → jamais plus de 5 billets remboursés, `quantitySold` exact, passage `PARTIALLY_REFUNDED` puis `REFUNDED` ; non-rétrogradation sur `PARTIALLY_REFUNDED` ; webhook `refunded` rejoué 10 fois → 1 seul effet ; annulation → `.eml` d'annulation généré). Aucune route HTTP de remboursement exposée avant la Phase 2.

---

## 4. Phase 1 — Authentification et autorisations (`auth`) — **LIVRÉE (jalon M2)**

**Objectif** : authentifier les utilisateurs et agents avec des sessions révocables stockées en PostgreSQL (`AuthSession`), tout en préservant à 100 % le parcours invité existant (`x-order-access-token`).

**Écart délibéré par rapport au texte initial (décisions tracées)** :
- **Intégration first-party** : `@nestjs/authentication@1.1.0` + `@nestjs/authorization@1.0.0` sont enregistrés globalement (`AuthenticationModule.forRoot({})` puis `AuthorizationModule.forRoot()`, après `ThrottlerModule` pour garantir l'ordre `ThrottlerGuard → AuthenticationGuard → AuthorizationGuard`). Le provider `OpaqueSessionProvider extends AuthenticationProvider` est enregistré à `order: 0` via `AuthenticationRegistry` et s'appuie sur `AuthSession` (`tokenHash`, `revokedAt`, `expiresAt`) + `User.status = ACTIVE` : **aucune JWT de session**, aucune table de session générique, aucun `InMemorySessionStore` (`sessionCookie = false`). `PasswordHasher` (scrypt `logN: 17`) est injecté depuis le token global (overridé à `logN: 10` en tests).
- **`@Authenticate({ optional: true })` + `@Can.Anyone()`** (et non `@Public()`) sur les 5 routes commandes : `@Public()` court-circuite les providers et laisse `@CurrentUser()` à `null`, alors que les routes commandes doivent rattacher `Order.userId` en session tout en laissant passer les invités. `@Public()` reste utilisé sur les routes `/auth/*` publiques, `/health`, `/ready`, webhook Bictorys, `/dev/payments/*` et `/tickets/*`.
- **CSRF (§4.2)** : vérifié dans `OpaqueSessionProvider` et explicitement dans `/auth/refresh` et `/auth/logout` (`@Public()` court-circuite le provider) pour les mutations par cookie : `Origin` normalisé dans `CORS_ORIGINS`, ou à défaut `Sec-Fetch-Site ∈ {same-origin, none}` ; sinon `403 CSRF_FORBIDDEN`. Bearer exempt.
- **Emails de secrets (§4.6 choix 1)** : envoi direct post-commit via `MailerPort` sans événement Outbox (aucun secret en clair dans `OutboxEvent.payload`, `AuditLog` ou les logs). `AUTH_TOKEN_SECRET` optionnel (>= 32 caractères) ajoute un HMAC-SHA256 sur les `AuthToken.tokenHash` ; `APP_PUBLIC_URL` (optionnel, défaut `APP_URL`) construit les liens.
- **Sous-lot 1b (livré)** : Google OAuth (`AuthProvider.GOOGLE`, `AuthAccount`) : `GET /auth/google` (state + nonce + PKCE, cookie court HMAC `eventflow_oauth`), `GET /auth/google/callback` (vérification state/nonce/PKCE, échange code serveur-à-serveur, liaison par `sub`, liaison email uniquement si `email_verified=true`, sinon `EMAIL_ALREADY_IN_USE_UNVERIFIED`), `POST /auth/google/exchange` (code d’échange one-time 60 s stocké côté Redis, renvoie la session opaque + pose le cookie). Même session opaque/révocable que le login email/mot de passe.

### 4.1 Packages et intégration NestJS 12

- Installer les packages first-party compatibles avec Nest 12 (versions vérifiées sur npm : `1.1.0` et `1.0.0`, peer `@nestjs/core ^12.0.0`) :
  ```bash
  npm i @nestjs/authentication@1.1.0 @nestjs/authorization@1.0.0
  ```
- Lire la documentation exacte de la version installée (`https://docs.nestjs.com/security/authentication.md` et `https://docs.nestjs.com/security/authorization.md`) avant de configurer :
  - Le store de sessions / repository custom pour que `@nestjs/authentication` s'appuie sur **`AuthSession`** (`tokenHash`, `expiresAt`, `revokedAt`) et non sur une nouvelle table générique. Si le package impose sa propre table de session, trancher explicitement : soit adapter sa table par migration SQL propre, soit brancher un `AuthGuard` maison léger sur un service `SessionService` utilisant `AuthSession` (le modèle Prisma `AuthSession` + `PasswordHasher` de `@nestjs/authentication` restent pleinement utilisables même sans son store par défaut). Documenter le choix dans `docs/architecture.md`.
  - `@nestjs/authorization` : configurer les policies (`Policy` providers, `@Can(...)`, `AuthorizationService.authorize()`).
- **Activation progressive obligatoire pour ne pas casser les routes existantes** :
  1. Poser `@Public()` explicitement sur **toutes** les routes publiques actuelles avant d'enregistrer les guards globaux en `APP_GUARD` (après `ThrottlerGuard` dans l'ordre de déclaration des providers `APP_GUARD`) :
     - `HealthController` (`/health`, `/ready`).
     - Contrôleur webhook Bictorys (sécurisé par signature HMAC `secretVerified` + vérification API, pas par session).
     - `OrdersController` : `POST /orders`, `GET /orders/:reference`, `POST /orders/:reference/payments`, `POST /orders/:reference/cancel` (protégés par leur propre logique `x-order-access-token` et/ou session propriétaire — voir 4.4).
     - `TicketsController` : `GET /tickets/:publicCode`, `GET /tickets/:publicCode/pdf` (jusqu'à bascule sur la route commande), nouvelle route `GET /orders/:reference/tickets/:publicCode/pdf` (`@Public()` car contrôle par `x-order-access-token` dans le use-case).
     - `DevPaymentsController` : `@Public()` + garde existante `PAYMENT_DRIVER === 'fake'` (sinon 404).
     - Endpoints `/auth/login`, `/auth/register`, `/auth/forgot-password`, `/auth/reset-password`, `/auth/verify-email`, `/auth/refresh` (`@Public()`).
  2. `@nestjs/authorization` refuse par défaut une route sans policy déclarée lorsque son guard global est actif : soit annoter chaque route protégée avec `@Can(...)` / policy explicite, soit utiliser un guard d'habilitation basé sur nos `OrganizerRoleGuard` / `PlatformAdminGuard` métier (simples et explicites) tout en utilisant `AuthorizationService` pour les vérifications objet dans les services. Recommandation pragmatique : `@Can` pour les rôles plateforme et policies d'organisation sur les ressources ciblées, `OrganizerMembershipGuard` pour résoudre le membership d'URL et éviter les doubles requêtes SQL (mis en cache de requête sur `request`).

### 4.2 Structure du module (`src/modules/auth/`, service simple — pas de CA lourde)

- Fichiers : `auth.module.ts`, `auth.controller.ts`, `auth.service.ts`, `session.service.ts`, `token-hasher.util.ts` (`sha256Hex` réutilisé), `password.service.ts` (wrappe `PasswordHasher` de `@nestjs/authentication` — scrypt, pas de `bcrypt` tiers), DTO Zod dans `dto/`, guards/decorators dans `src/shared/auth/` ou `auth/` (`@CurrentUser()`, `@Public()` réexporté depuis le package officiel).
- Principe clé : **token opaque de session, jamais de JWT de session auto-contenu** — la vérification d'une session lit `AuthSession` en base (`WHERE tokenHash = sha256(token) AND "revokedAt" IS NULL AND "expiresAt" > now`) jointe à `User` (`status = ACTIVE`). Ainsi une suspension de compte (`User.status = SUSPENDED`) ou une révocation prend effet **immédiatement** sans attendre l'expiration d'un JWT. Le token opaque (32 octets `randomBytes(32).toString('base64url')`) n'est jamais stocké en clair : seul `tokenHash` (`sha256` hex, 64 chars) l'est.
- Transport du token : support `Authorization: Bearer <token>` (mobile, outils de scan) **et** cookie `HttpOnly; SameSite=Lax; Path=/` (`Secure` si `NODE_ENV=production`). Si cookie activé, exiger une protection CSRF pour les mutations `POST/PATCH/DELETE` par cookie (vérification header `Origin` de la liste `CORS_ORIGINS` ou token CSRF) ; en mode Bearer pur, CSRF non applicable.

### 4.3 Endpoints `/auth` (préfixe global `/api/v1` existant)

| Méthode & route | Accès | Entrée Zod | Règles métier et sécurité |
| --- | --- | --- | --- |
| `POST /auth/register` | `@Public()` + `@Throttle` 5/min | `email`, `password` (12–128 chars, complexité simple exigée), `firstName?`, `lastName?`, `phone?` | Normalise `email` (trim + lowercase). Crée `User` `PENDING_VERIFICATION` (`passwordHash` scrypt) ou ne fait rien si email déjà pris (réponse **identique 202 générique** pour empêcher l'énumération d'emails). Génère `AuthToken` `EMAIL_VERIFICATION` (`tokenHash`, TTL 24 h), enqueue Outbox `auth.email_verification` (`deduplicationKey` sur `AuthToken.id`). |
| `POST /auth/verify-email` | `@Public()` + `@Throttle` | `token` | `sha256(token)` → consommation atomique `updateMany({ where: { tokenHash, purpose: EMAIL_VERIFICATION, consumedAt: null, expiresAt: { gt: now } }, data: { consumedAt: now } })`. Seulement si `count === 1` : `User` → `ACTIVE`, `emailVerifiedAt = now`, révoque les autres `AuthToken` `EMAIL_VERIFICATION` du compte. Sinon `400` générique `INVALID_OR_EXPIRED_TOKEN`. |
| `POST /auth/login` | `@Public()` + `@Throttle` 5/min | `email`, `password` | **Toujours** appeler `passwordHasher.verify(password, user?.passwordHash)` (dummy hash intégré pour email inconnu ou compte Google sans mot de passe) avant tout rejet `401 INVALID_CREDENTIALS` générique. Ensuite seulement vérifier `User.status` : `SUSPENDED` → `403 ACCOUNT_SUSPENDED` ; `PENDING_VERIFICATION` (ou `emailVerifiedAt` nul si non confirmé) → `403 EMAIL_NOT_VERIFIED`. Crée `AuthSession` (`tokenHash`, `expiresAt` = now + 7 jours glissants ou configuré `AUTH_SESSION_TTL_DAYS`, `ipAddress`, `userAgent` tronqué à 512), met à jour `lastLoginAt`. |
| `POST /auth/refresh` | `@Public()` + `@Throttle` 20/min | token cookie ou body | **Rotation atomique** : `updateMany` sur `AuthSession` (`tokenHash = ancienHash`, `revokedAt: null`, `expiresAt > now`) posant `revokedAt = now` + création de la nouvelle `AuthSession` dans la **même TX**. Si `count === 0` → `401`. Deux refresh parallèles du même token produisent exactement 1 succès et 1 refus. |
| `POST /auth/logout` | Session optionnelle (`@Public()` ou authentifié tolérant) | — | Révoque la session présentée (`revokedAt = now` idempotent) et efface le cookie, répond `204` même si déjà révoqué. |
| `POST /auth/forgot-password` | `@Public()` + `@Throttle` 5/min | `email` | Réponse **202 générique constante**. Si `User` existe, `status = ACTIVE` et possède un `passwordHash` (compte non Google-only) : crée `AuthToken` `PASSWORD_RESET` (`sha256`, TTL 30 min) + Outbox `auth.password_reset` (handler enregistré dans `NotificationsService`). |
| `POST /auth/reset-password` | `@Public()` + `@Throttle` | `token`, `newPassword` | Consommation atomique `AuthToken` (`purpose = PASSWORD_RESET`, `consumedAt: null`, `expiresAt > now` → `count === 1` dans TX) + mise à jour `passwordHash` + révocation de **toutes** les `AuthSession` actives du user (`revokedAt = now` où `revokedAt IS NULL`) + invalidation des autres `AuthToken` `PASSWORD_RESET` du compte. |
| `GET /auth/me` | Authentifié | — | Profil public du compte (`id`, `email`, `firstName`, `lastName`, `phone`, `avatarUrl`, `platformRole`, `status`, `emailVerifiedAt`) — presenter strict. |
| `PATCH /auth/me` | Authentifié | `firstName?`, `lastName?`, `phone?`, `avatarUrl?` | Mise à jour des seuls champs fournis (`email` non modifiable ici). |
| `POST /auth/change-password` | Authentifié | `currentPassword`, `newPassword` | `passwordHasher.verify` sur l'ancien, nouveau hash scrypt, révoque toutes les sessions **sauf** la session courante (ou toutes + nouvelle session courante : choisir la révocation de toutes les autres sessions pour sécurité et simplicité). |

- **Variables d'environnement à ajouter** (`env.validation.ts` + `.env.example`) : `AUTH_SESSION_TTL_DAYS` (défaut `7`), `AUTH_TOKEN_PEPPER` optionnel (ou secret HMAC dédié `AUTH_TOKEN_SECRET` ≥ 32 caractères pour hacher les `AuthToken` avec HMAC-SHA256 au lieu de SHA-256 simple — recommandé pour les liens de reset), `APP_PUBLIC_URL` (ex. `http://localhost:3000` ou URL du frontend, pour construire les liens email de vérification/reset).

### 4.4 Commandes : rattachement au compte et double mode d'accès (`orders` CA)

- Modifier `CreateOrderInput` et `CreateOrderUseCase` : accepter `userId?: string | null` fourni par le contrôleur depuis le `CurrentUser` **uniquement** (jamais depuis le body client), le passer à `orders.create({ userId: input.userId ?? null, ... })` (le repository `create` doit accepter `userId`). Si l'utilisateur est connecté et n'a pas fourni `buyerEmail`/`buyerName`, les pré-remplir depuis son profil (adapter `createOrderSchema` en rendant `buyerName`/`buyerEmail` optionnels quand authentifié via `.superRefine` côté service/use-case, ou garder `buyerName`/`buyerEmail` explicites au checkout — recommandation simple : garder `buyerName`/`buyerEmail` au formulaire pré-rempli côté front, le serveur force `userId` du token de session).
- Étendre `GetOrderUseCase` et `CancelOrderUseCase` (et `OrdersController` via un décorateur `@OptionalCurrentUser()` couplé à `@Authenticate({ optional: true })` si disponible dans `@nestjs/authentication`, sinon un guard optionnel maison) pour accepter `{ accessToken?: string, user?: { id, email, status } }` :
  - Accès accordé si `OrderAccessTokenService.verify` réussit (hash `timingSafeEqual` existant) **OU** si `order.userId !== null && order.userId === user.id` (ou `user.emailVerifiedAt != null && order.buyerEmail === user.email`).
  - Sans token valide ni session propriétaire → toujours `401` comme aujourd'hui.
- Endpoints `me` : `GET /me/orders` (liste paginée des commandes où `userId = currentUser.id`, tri `createdAt desc`) dans `OrdersModule` (protégé par session, pas `@Public()`).

### 4.5 OAuth Google (`AuthAccount`, `AuthProvider.GOOGLE`) — sous-lot 1b après email/mot de passe

- `AuthProvider` ne contient que `GOOGLE` ; `AuthAccount` impose `@@unique([provider, providerAccountId])`.
- Privilégier le flux OIDC Authorization Code côté serveur offert par `@nestjs/authentication` (si couvert par sa config OIDC/Google), avec `state`, `nonce` et PKCE vérifiés via cookie court `HttpOnly` `SameSite=Lax` (5 min) ; sinon vérification de code côté backend via client OIDC (`openid-client`/`oauth4webapi` — attention à `transformIgnorePatterns` Jest §2.3).
- Endpoints : `GET /auth/google` (`@Public()`, redirige vers Google avec état signé) et `GET /auth/google/callback` (`@Public()`).
- Logique TX au callback :
  - Récupérer `sub` (identifiant Google stable — jamais l'email seul comme clé externe), `email`, `email_verified`, nom/prénom, `picture`.
  - Chercher `AuthAccount` par `(GOOGLE, sub)`. S'il existe → retrouver son `User` (vérifier `status !== SUSPENDED`).
  - Sinon, si `email_verified === true` et qu'un `User` avec cet `email` existe → lier l'`AuthAccount` à cet `User` existant (liaison sûre car Google atteste de l'email vérifié). Si `email_verified` n'est pas vrai → ne pas lier automatiquement à un compte existant (erreur métier `EMAIL_ALREADY_IN_USE_UNVERIFIED` invitant à se connecter par mot de passe).
  - Sinon créer `User` (`status = ACTIVE`, `emailVerifiedAt = now`, `passwordHash = null`, `avatarUrl` si fourni).
  - Créer une `AuthSession` standard (`tokenHash`), mettre à jour `lastLoginAt`, poser le cookie ou rediriger vers `APP_PUBLIC_URL` avec code d'échange à usage unique (éviter de passer le token de session dans le fragment/query URL longue durée — un code d'échange court de 60 s échangé par `POST /auth/google/exchange` est le plus propre).

### 4.6 Emails et handlers Outbox à enregistrer en Phase 1

- Ajouter dans `src/shared/events/outbox-event-types.ts` : `AUTH_EMAIL_VERIFICATION_EVENT = 'auth.email_verification'`, `AUTH_PASSWORD_RESET_EVENT = 'auth.password_reset'`.
- Handlers enregistrés dans `NotificationsService.onModuleInit()` (et donc présents dans `AppModule` comme dans `bootstrapTestApp`) :
  - Payload Zod validé (`{ userId, tokenId }` — passer uniquement les IDs dans `OutboxEvent.payload` et **non le token en clair**, ou reconstruire/passer le secret uniquement si l'Outbox ne le conserve pas ? L'Outbox stocke `payload` en base JSON : **ne jamais stocker le token en clair dans `OutboxEvent.payload`** !).
  - **Point d'architecture important** : comment envoyer le lien contenant le token secret sans le stocker en clair dans `OutboxEvent.payload` ni dans `AuthToken` ? Deux solutions propres :
    1. Envoi direct via `MailerPort` après commit (hors TX) pour ces deux seuls emails d'authentification (avec `try/catch` loggué + endpoint permettant de renvoyer un lien), **sans** passer par l'Outbox — car le secret ne doit vivre qu'en mémoire le temps de l'envoi, tout comme `accessToken` de commande n'est jamais stocké en clair. **Recommandé** : simplicité, sécurité maximale, pas de fuite dans les dumps de la table `OutboxEvent`.
    2. Ou token déterministe signé type JWT à durée limitée reconstruit par le worker à partir de `AuthToken.id` + secret serveur — inutilement complexe.
  - Retenir donc l'**envoi direct post-commit via `MailerPort`** pour `verify-email` et `reset-password` (pas d'événement Outbox contenant un secret en clair). En dev/test, les `.eml` sont écrits dans `STORAGE_DIR` et les tests d'intégration lisent le lien dedans.

**Tests Phase 1** : unitaires (hash/vérif mot de passe, `SessionService`, rotation `count`, presenter anti-fuite de champs hashés) ; intégration `eventflow_test` : register → lecture du `.eml` → `verify-email` (2 appels parallèles du même lien → 1 seul réussit) → login → refresh 10× parallèles (exactement 1 succès, 9 `401`) → suspension de l'utilisateur en base → `GET /auth/me` renvoie immédiatement `401`/`403` → `reset-password` révoque toutes les sessions ; non-régression complète du parcours invité sans aucun header `Authorization` (`npm run test:integration` existant passe tel quel grâce aux `@Public()`).

---

## 5. Phase 2 — Organisateurs, membres, invitations, audit et exposition des remboursements

**Objectif** : permettre à des utilisateurs authentifiés de créer et gérer une structure organisatrice, gérer son équipe avec des rôles précis, et laisser un administrateur plateforme valider/suspendre les organisateurs.

### 5.1 Structure (`src/modules/organizers/`, service simple)

- Module unique couvrant `Organizer`, `OrganizerMember`, `OrganizerInvitation` + policies/guards de rôles (`OrganizerRoleGuard`, `PlatformAdminGuard`) exportés pour être réutilisés par `EventsModule`, `TicketsModule`, `PaymentsModule` (routes protégées).
- Fichiers : `organizers.module.ts`, `organizers.controller.ts` (`/organizers`), `organizer-members.controller.ts` (membres/invitations), `admin-organizers.controller.ts` (`/admin/organizers`), `organizers.service.ts`, `organizer-members.service.ts`, `organizer-access.service.ts` (résolution du membership actif d'un utilisateur sur un organisateur donné, `OrganizerRoleGuard`, policy `OrganizerPolicy` pour `AuthorizationService`), DTO Zod dans `dto/`.
- `OrganizersModule` importe `DatabaseModule`, `AuditModule` (§5.4), `NotificationsModule`/`MailerPort` pour l'email d'invitation, et exporte `OrganizerAccessService`, `OrganizerRoleGuard`, `PlatformAdminGuard`.

### 5.2 Service d'accès et matrice des rôles `OrganizerRole`

`OrganizerRoleGuard` lit `:organizerId` (ou `:id` selon le contrôleur) dans les paramètres de route, vérifie la session (`request.user`), charge `OrganizerMember` où `organizerId`, `userId`, `status = ACTIVE` (mise en cache sur la requête pour la policy suivante), vérifie que `member.role` fait partie des rôles autorisés par un décorateur `@OrganizerRoles(OrganizerRole.OWNER, ...)` et que `Organizer.status !== ARCHIVED` (ou `SUSPENDED` selon la règle : un organisateur `SUSPENDED` doit conserver l'accès à ses commandes/remboursements en lecture même s'il ne peut plus vendre — **recommandation** : `OrganizerRoleGuard` bloque uniquement `ARCHIVED` pour les opérations de gestion ; la vente est déjà bloquée par `CreateOrderUseCase`).

| Capacité | `OWNER` | `ADMIN` | `STAFF` | `CHECKIN_AGENT` |
| --- | --- | --- | --- | --- |
| Voir événements, commandes, billets, stats de son org | Oui | Oui | Oui | Non (sauf info billet au scan) |
| Créer / modifier événements, `TicketType`, `PromoCode` (brouillon ou publié selon règles) | Oui | Oui | Non | Non |
| Publier / annuler un événement | Oui | Oui | Non | Non |
| Rembourser des billets (`POST .../refunds`) | Oui | Oui | Non | Non |
| Exporter la liste des participants | Oui | Oui | Oui | Non |
| Scanner (check-in) / voir historique check-in de l'event | Oui | Oui | Oui | Oui |
| Inviter `STAFF` / `CHECKIN_AGENT`, changer leur rôle, les révoquer | Oui | Oui | Non | Non |
| Inviter / promouvoir / rétrograder / retirer un `ADMIN` | Oui | Non | Non | Non |
| Voir la balance et l'historique des `Payout` | Oui | Oui (lecture) | Non | Non |
| Créer une demande de `Payout` / modifier infos de reversement | Oui | Non | Non | Non |
| Modifier `commissionRateBps` ou `Organizer.status` | Non (admin plateforme uniquement) | Non | Non | Non |

- **Invariant dernier propriétaire** : toute opération qui retire, suspend, révoque ou rétrograde un membre `OWNER` s'exécute sous verrou `SELECT id FROM "Organizer" WHERE id = $1::uuid FOR UPDATE` puis comptage des membres `OWNER` au statut `ACTIVE` ; si le membre cible est le dernier `OWNER` actif → `409 LAST_OWNER_REQUIRED`.
- Un utilisateur suspendu au niveau plateforme (`User.status = SUSPENDED`) est déjà rejeté par la vérification de session (§4.2).

### 5.3 Endpoints organisateurs et administration

| Méthode & route | Rôle requis | Description et règles |
| --- | --- | --- |
| `GET /organizers/:slug` | `@Public()` | Profil vitrine public si `status === ACTIVE` (sinon 404) : `name`, `slug`, `description`, `logoUrl`, `coverImageUrl` (sans `commissionRateBps` ni données internes). |
| `POST /organizers` | Authentifié `ACTIVE` + `@Throttle` | Crée `Organizer` (`status = PENDING_VERIFICATION`, `slug` normalisé unique — `409` si doublon via index unique) + `OrganizerMember` (`userId` courant, `role = OWNER`, `status = ACTIVE`, `acceptedAt = now`) dans une TX + `AuditLog`. |
| `GET /organizers/me` | Authentifié | Organisations de l'utilisateur connecté (ses memberships `PENDING`/`ACTIVE`/`SUSPENDED` avec `organizer` résumé et `role`, `status` du membership). |
| `GET /organizers/:organizerId` | Membre (tous rôles listés en lecture organisation, ou `STAFF` et +) | Détail de l'organisation + rôle du demandeur + nombre de membres actifs. |
| `PATCH /organizers/:organizerId` | `OWNER` ou `ADMIN` | `name`, `description`, `logoUrl`, `coverImageUrl`, `contactEmail`, `contactPhone`. `slug` non modifiable en V1 (évite de casser les liens publics). Jamais `commissionRateBps` ni `status`. |
| `GET /organizers/:organizerId/members` | `OWNER`, `ADMIN` | Liste des `OrganizerMember` (avec infos non sensibles du `User` : `id`, `email`, `firstName`, `lastName`, `avatarUrl`). |
| `POST /organizers/:organizerId/invitations` | `OWNER`/`ADMIN` (`OWNER` seul pour inviter un `ADMIN`) | Body `{ email, role }` (`role` ∈ `ADMIN`, `STAFF`, `CHECKIN_AGENT` — jamais `OWNER`). Si le rôle est `ADMIN`, exige `OWNER`. Génère token 32 octets base64url/hex (pour `tokenHash` `VarChar(64)`, utiliser `sha256` hex = exactement **64 caractères** qui rentrent pile dans `VarChar(64)`), `expiresAt` = now + 7 jours. Révoque les invitations précédentes encore en attente pour le même `(organizerId, email)` (ou les marque `revokedAt` pour que l'ancien lien cesse de fonctionner). Envoie l'email d'invitation **directement post-commit via `MailerPort`** (pas de token en clair dans l'Outbox, même règle qu'en §4.6). |
| `POST /organizers/invitations/accept` | Authentifié | Body `{ token }`. Recherche par `tokenHash = sha256(token)` avec `revokedAt: null`, `acceptedAt: null`, `expiresAt > now`. Vérifie que `invitation.email.toLowerCase() === currentUser.email.toLowerCase()` (sinon `403 INVITATION_EMAIL_MISMATCH`, même si le lien est valide : un lien transféré à un tiers ne peut pas être accepté par un autre compte). Dans la TX : consommation atomique `updateMany` `WHERE id AND acceptedAt IS NULL` → `count === 1`, puis `upsert` `OrganizerMember` sur `(organizerId, userId)` avec `role = invitation.role`, `status = ACTIVE`, `acceptedAt = now`, + `AuditLog`. |
| `POST /organizers/:organizerId/invitations/:invitationId/revoke` | `OWNER`/`ADMIN` (selon règle d'invitation du rôle visé) | `revokedAt = now` si non déjà acceptée, idempotent. |
| `PATCH /organizers/:organizerId/members/:memberId` | `OWNER`/`ADMIN` (selon matrice) | Change `role` (`STAFF`/`CHECKIN_AGENT` par `OWNER`/`ADMIN` ; `ADMIN` uniquement par `OWNER`) ou `status` (`ACTIVE`/`SUSPENDED`/`REVOKED`). Sous verrou `Organizer FOR UPDATE` + garde dernier `OWNER` + un `ADMIN` ne peut pas toucher un autre `ADMIN` ou un `OWNER`. |
| `DELETE /organizers/:organizerId/members/:memberId` | `OWNER`/`ADMIN` (mêmes règles) | Retire le membre (préférer `status = REVOKED` pour conserver l'historique `AuditLog`/relations — recommander soft-revoke plutôt que suppression physique pour préserver `AuditLog` et l'historique). Un membre peut aussi quitter l'organisation lui-même (`POST /organizers/:organizerId/members/leave`, sous la même garde dernier `OWNER`). |
| `GET /admin/organizers` | `platformRole = ADMIN` (`PlatformAdminGuard`) | Liste paginée filtrable par `status`. |
| `POST /admin/organizers/:id/verify` | `platformRole = ADMIN` | `PENDING_VERIFICATION` → `ACTIVE` (`updateMany` conditionnel, 409 si déjà `SUSPENDED`/`ARCHIVED`), `AuditLog` (`before`/`after` statut). Débloque la publication d'événements et le checkout. |
| `POST /admin/organizers/:id/suspend` | `platformRole = ADMIN` | `ACTIVE` → `SUSPENDED` (coupe immédiatement les nouvelles commandes car `CreateOrderUseCase` exige `OrganizerStatus.ACTIVE`), `AuditLog`. Option : annuler en masse les `PENDING_PAYMENT` non désiré par défaut (les laisser expirer naturellement). |
| `POST /admin/organizers/:id/archive` | `platformRole = ADMIN` | `→ ARCHIVED` (masque la vitrine publique, interdit nouvelles modifications de catalogue), `AuditLog`. |
| `PATCH /admin/organizers/:id/commission` | `platformRole = ADMIN` | Body `{ commissionRateBps: int 0..5000 }` (plafond raisonnable 50 %, configurable). Ne change que les **nouvelles** commandes grâce au snapshot `Order.commissionAmount` (§3.4). `AuditLog` obligatoire. |

### 5.4 Journal d'audit (`AuditLog`) — infrastructure légère, pas un module CRUD

- Créer `src/infrastructure/audit/` : `AuditModule` (fournit et exporte `AuditService`, non global) et `AuditService` avec une méthode unique `record(tx: TransactionContext, entry: { actorUserId?: string | null; organizerId?: string | null; action: string; entityType: string; entityId: string; before?: Record<string, unknown> | null; after?: Record<string, unknown> | null; ipAddress?: string | null })`.
- Appelé **dans la TX métier** de chaque mutation sensible (création/validation/suspension organisateur, changement commission, rôles/invitations, publication/annulation événement, remboursement, payout) → pas de log d'audit pour une action qui a été rollbackée.
- Sanitisation systématique dans `AuditService` : suppression récursive des clés `password`, `passwordHash`, `token`, `tokenHash`, `qrToken`, `qrTokenHash`, `accessToken`, `accessTokenHash`, `secret`, `apiKey` avant sérialisation JSON. Longueur de `action` ≤ 100 et `entityType` ≤ 80 (bornes du schéma Prisma).
- Endpoint de consultation réservé : `GET /admin/audit-logs` (`platformRole = ADMIN`, filtres `organizerId`, `action`, `entityType` + `entityId`, pagination par curseur `createdAt`/`id`) dans un petit `AdminAuditController` du même dossier `audit/` (importé dans `AppModule`).

### 5.5 Câblage HTTP sécurisé des remboursements développés en Phase 0

Maintenant que les guards d'authentification et de rôle existent, exposer dans `PaymentsModule` un `RefundsController` (ou routes ajoutées à un contrôleur dédié dans `payments`) :

- `POST /orders/:reference/refunds` — **Authentifié requis (pas `@Public()`)** + résolution de l'organisateur depuis la commande (`order.event.organizerId`) avec `OrganizerRoleGuard` ou `AuthorizationService.authorize` vérifiant `OWNER`/`ADMIN` de cette organisation (ou `platformRole = ADMIN` pour `allowCheckedIn`). Entrée Zod : `ticketIds` (1 à 100 UUID distincts), `reason` (string 3..500), header `Idempotency-Key` obligatoire (1..180). Réponse `200`/`202` selon `Refund.status` (`SUCCEEDED` ou `PENDING`) mappée proprement (`id`, `amount`, `currency`, `status`, `reason`, `processedAt`). Ne jamais renvoyer de secret.
- `GET /orders/:reference/refunds` — Même habilitation (`OWNER`/`ADMIN` organisateur, ou `platformRole = ADMIN`) : liste des remboursements de la commande.
- `GET /refunds/:id` — Titulaire (`createdByUserId` ou rôle `OWNER`/`ADMIN` de l'organisateur) ou `platformRole = ADMIN`. Pour le client final ayant payé, il verra le statut de ses remboursements via `GET /orders/:reference` (présenter les billets remboursés dans le presenter de commande, sans exposer les remboursements d'autrui).

**Tests Phase 2** :
- Matrice d'accès HTTP (Supertest sur `eventflow_test`) : chaque rôle `OWNER`/`ADMIN`/`STAFF`/`CHECKIN_AGENT` testé positivement et négativement (un `STAFF` reçoit `403` sur invitation et remboursement ; un `ADMIN` d'une org A reçoit `403` sur l'org B — IDOR inter-organisations couvert systématiquement).
- Concurrence : retrait/rétrogradation simultanée des 2 derniers `OWNER` → exactement 1 réussit et il reste toujours ≥ 1 `OWNER` `ACTIVE`. Acceptation de la même invitation 10× en parallèle → 1 seul succès, 1 seul `OrganizerMember`, `acceptedAt` unique. Acceptation d'une invitation par un compte d'un autre email → `403`. Invitation acceptée puis ancien lien rejoué → refus. Suspension d'un organisateur → `POST /orders` sur son événement `PUBLISHED` renvoie `403`/`409` métier existant (`EventNotPublishedException`).
- Remboursements via HTTP : `POST /orders/:reference/refunds` par `OWNER` réussit, par `STAFF` → `403`, sans session → `401` ; remboursement avec `Idempotency-Key` rejoué → même `Refund` retourné, `gateway.refund` appelé une seule fois (espion) ; tentative de rembourser 2× le même `ticketId` (séquentiel et parallèle) → refusée proprement.

---

## 6. Phase 3 — Catalogue événementiel, tarifs, codes promo et cycle de vie événement

**Objectif** : offrir le catalogue public de découverte d'événements et le back-office complet de création/gestion d'événements, sans multiplier les modules CRUD.

### 6.1 Regroupement en un seul module `EventsModule` (`src/modules/events/`)

- **Un seul module `events`** regroupe la gestion HTTP de `Category`, `Event`, `TicketType` (paramétrage, **pas** l'adaptateur de stock) et `PromoCode` (configuration, **pas** le moteur de calcul de remise qui reste `OrderPricingService` dans `orders`).
- `TicketTypesModule` existant reste inchangé dans son rôle : il fournit `TicketInventoryPort` (`TicketInventoryAdapter`) à `PaymentsModule` et `OrdersModule`. `EventsModule` n'importe **pas** `OrdersModule` pour le checkout (il lit seulement les tables), mais peut importer un service exporté d'`OrdersModule` pour l'expiration groupée lors de l'annulation d'un événement — vérifier à l'implémentation qu'il n'y a pas de cycle d'import TypeScript au niveau des fichiers (passer par une interface de service injectée ou par `OrderCancellationService` placé dans `OrdersModule` qui n'importe rien de `EventsModule`).
- Fichiers du module : `events.module.ts`, contrôleurs séparés par audience (ce n'est pas du découpage CRUD superflu mais une séparation publique / back-office / admin claire) :
  - `public-events.controller.ts` (`/events`, `/categories` en lecture publique) — `@Public()`.
  - `organizer-events.controller.ts` (`/organizers/:organizerId/events...` — événements, `ticket-types`, `promo-codes` imbriqués).
  - `admin-categories.controller.ts` (`/admin/categories` — gestion `Category` réservée à `platformRole = ADMIN`).
  - Services : `events.service.ts`, `public-events.service.ts`, `ticket-types-admin.service.ts` (nommé `event-ticket-types.service.ts` pour ne pas confondre avec `TicketTypesModule`), `promo-codes.service.ts`, `categories.service.ts`.
- `EventsModule` importe `OrganizersModule` (pour `OrganizerRoleGuard` / `OrganizerAccessService`) et `OrdersModule` / `PaymentsModule` uniquement si nécessaire pour l'annulation d'événement (§6.4).

### 6.2 Catalogue public (`@Public()`, cache-friendly, sans fuite de champs privés)

- **`GET /categories`** : catégories `isActive = true`, tri `name asc`. Schéma réponse `{ id, name, slug, description, imageUrl }`.
- **`GET /events`** :
  - Query Zod (`z.strictObject` avec `z.coerce.number()` où pertinent) : `page` (défaut 1, max sûr), `limit` (défaut 20, max 50), `city` (max 120), `categorySlug` (ou `categoryId` UUID), `type` (`IN_PERSON` | `ONLINE` | `HYBRID`), `from` / `to` (ISO datetime), `q` (max 100, recherche insensible à la casse sur `title`), `sort` (`startsAt_asc` par défaut, `createdAt_desc` en option bornée).
  - Filtre SQL impératif (toujours présent, non contournable par la query) : `status = EventStatus.PUBLISHED`, `visibility = EventVisibility.PUBLIC`, `organizer = { status: OrganizerStatus.ACTIVE }`, et `startsAt >= from` (par défaut `startsAt >= now` pour afficher les événements à venir, sauf si `includePast=true` non exposé au public). L'index `[status, visibility, startsAt]` existant couvre ce tri/filtre.
  - Réponse paginée `{ items: [...], meta: { page, limit, total, totalPages } }` : présenter `{ id, slug, title, description (extrait tronqué), coverImageUrl, type, venueName, city, country, startsAt, endsAt, timezone, organizer: { name, slug, logoUrl }, category: { name, slug } | null, minPrice (prix minimum des `TicketType` `ACTIVE` calculé via `groupBy`/`min` ou sous-requête), currency: 'XOF' }`. **Jamais `onlineUrl`** dans la liste.
- **`GET /events/:id`** (UUID de l'événement — choisi parce que `Event.slug` n'est unique que par `(organizerId, slug)`) :
  - Mêmes gardes `PUBLISHED` + `PUBLIC` + `organizer.status === ACTIVE` (sinon 404 pour ne pas révéler l'existence d'un brouillon privé). Route alternative par slugs `GET /organizers/:organizerSlug/events/:eventSlug` possible dans le même contrôleur (lookup `findFirst({ where: { slug, organizer: { slug: organizerSlug, status: ACTIVE }, status: PUBLISHED, visibility: PUBLIC } })`) — recommandé pour de belles URLs sans migration de schéma.
  - Réponse : détail complet non sensible + `ticketTypes` (`id`, `name`, `description`, `price`, `currency`, `minPerOrder`, `maxPerOrder`, `salesStartAt`, `salesEndAt`, `status`, `available` booléen calculé depuis `quantityTotal - quantitySold - quantityReserved > 0`, et `remainingQuantity` borné ou non selon choix produit — recommander `remainingQuantity` utile au frontend). **Masquer `onlineUrl`** dans la réponse publique même pour `HYBRID`/`ONLINE`.
  - **Divulgation sécurisée de `onlineUrl`** : `GetOrderUseCase` (consultation authentifiée par `x-order-access-token` ou session propriétaire) inclut `event.onlineUrl` dans la réponse de commande **uniquement si** `order.status === PAID` (et `order.status` non `REFUNDED`) et `event.type` est `ONLINE` ou `HYBRID`. Ajouter ce champ au presenter de commande et à sa liste blanche.

### 6.3 Back-office événements, tarifs et promotions (`/organizers/:organizerId/...`)

Toutes les routes ci-dessous passent par `OrganizerRoleGuard` (membership `ACTIVE` de l'organisation du path) + règles de rôles de la matrice §5.2. Un événement (`:eventId`) chargé doit toujours être vérifié comme appartenant à `organizerId` du path (`where: { id: eventId, organizerId }`, sinon 404 — protection anti-IDOR systématique).

#### Événements

- `GET /organizers/:organizerId/events` (rôles `OWNER`, `ADMIN`, `STAFF`) : liste interne tous statuts, filtres `status` (`DRAFT`, `PUBLISHED`, `CANCELLED`, `COMPLETED`), `q`, pagination.
- `POST /organizers/:organizerId/events` (`OWNER`, `ADMIN`) — body Zod :
  - `title` (3..200), `slug` optionnel (généré depuis `title` normalisé ASCII minuscules + suffixe court aléatoire anti-collision, ou fourni `^[a-z0-9-]{3,200}$` ; conflit `[organizerId, slug]` → 409), `description?` (≤ 20 000 chars), `coverImageUrl?` (URL `https` ou chemin storage interne), `type` (`IN_PERSON` | `ONLINE` | `HYBRID`, défaut `IN_PERSON`), `visibility` (`PUBLIC` | `PRIVATE`, défaut `PUBLIC`), `categoryId` (UUID optionnel — vérifier `isActive = true`).
  - Lieu selon type (`superRefine`) : si `type !== ONLINE` → `venueName` (1..180) et `city` (1..120) requis (`address`, `country` défaut `'Senegal'`, `latitude`/`longitude` bornés `-90..90` / `-180..180` optionnels) ; si `type !== IN_PERSON` → `onlineUrl` requis, URL `https://` valide.
  - Dates : `startsAt`, `endsAt` (ISO datetimes) avec `endsAt > startsAt`, `timezone` valide IANA (`Intl.supportedValuesOf('timeZone')` ou try `new Intl.DateTimeFormat('fr-FR', { timeZone })`, défaut `'Africa/Dakar'`).
  - Crée l'`Event` en `status = DRAFT` (`publishedAt = null`, `cancelledAt = null`). Accepte optionnellement `ticketTypes: [...]` (1 à 20) dans la requête de création pour tout créer en une seule TX (ergonomie front).
  - `AuditLog` (`action: 'event.created'`).
- `GET /organizers/:organizerId/events/:eventId` (`OWNER`, `ADMIN`, `STAFF`) : détail complet interne **incluant `onlineUrl`**, `ticketTypes` (avec compteurs `quantitySold`, `quantityReserved`, `quantityTotal`) et `promoCodes` (dont `redemptionsCount`).
- `PATCH /organizers/:organizerId/events/:eventId` (`OWNER`, `ADMIN`) : modification des champs éditoriaux (`title`, `description`, `coverImageUrl`, `venueName`, `address`, `city`, `country`, `latitude`, `longitude`, `onlineUrl`, `timezone`, `categoryId`, `visibility` — `visibility` modifiable hors `CANCELLED`).
  - Sur événement `DRAFT` : `startsAt`/`endsAt` modifiables librement tant que `endsAt > startsAt` et `startsAt > now` (pour publier ensuite).
  - Sur événement `PUBLISHED` : interdire de modifier `startsAt`/`endsAt` s'il existe déjà des commandes `PAID` (sinon risque de litige billets ; proposer uniquement correction mineure ou passage par annulation) → `409 EVENT_HAS_ORDERS`; `type` non modifiable sur `PUBLISHED`.
  - `AuditLog` (`before`/`after` des champs modifiés uniquement).
- `POST /organizers/:organizerId/events/:eventId/publish` (`OWNER`, `ADMIN`, idempotent si déjà `PUBLISHED` → `200` sans effet de bord) :
  - Sous TX : verrouiller `Event` (`FOR UPDATE`), vérifier `Organizer.status === ACTIVE` (sinon `409 ORGANIZER_NOT_ACTIVE` avec message invitant à contacter la plateforme), vérifier `startsAt > now` (ou `endsAt > now` au minimum — recommander `startsAt > now` pour toute première publication), `endsAt > startsAt`, `status` ∈ `{ DRAFT, PUBLISHED }`, et présence d'au moins un `TicketType` au statut `ACTIVE` ayant `price >= 0` et `quantityTotal > 0` (sinon `409 EVENT_NO_ACTIVE_TICKET_TYPE`). Mettre `status = PUBLISHED`, `publishedAt = publishedAt ?? now`, `AuditLog` (`event.published`). Option : Outbox `event.published` uniquement si un handler email/abonnés est effectivement enregistré (sinon ne pas émettre).

#### `TicketType` (dans `event-ticket-types.service.ts`)

- `POST /organizers/:organizerId/events/:eventId/ticket-types` (`OWNER`, `ADMIN`) : body `{ name (1..120), description?, price (int >= 0), currency: z.literal('XOF').default('XOF'), quantityTotal (int >= 1, max ex. 100_000), minPerOrder (int >= 1, défaut 1, max 100), maxPerOrder (int >= minPerOrder, max 100 — aligné sur le max 100 de `createOrderSchema.items[].quantity`), salesStartAt?, salesEndAt?, status? (ACTIVE|INACTIVE) }`.
  - Règles : `currency` strictement `'XOF'` (évite tout mélange de devises dans une commande dont `currency` est unique). `salesEndAt > salesStartAt` si présents. `quantityTotal >= minPerOrder` non obligatoire (stock peut être partiellement vendu plus tard, mais à la création restons simple : `quantityTotal >= 1`). Unicité `[eventId, name]` (`409` si doublon de nom pour cet événement). Création interdite sur événement `CANCELLED` ou `COMPLETED`.
- `PATCH .../ticket-types/:ticketTypeId` (`OWNER`, `ADMIN`) : modification de `name`, `description`, `price` (autorisée uniquement si `quantitySold === 0` et `quantityReserved === 0` sur un événement publié — éviter de changer le prix sous les pieds des acheteurs ayant une commande réservée ; sur `DRAFT` autorisé), `quantityTotal` (**jamais `< quantitySold + quantityReserved`**, sinon `409` explicite avant même le CHECK SQL), `minPerOrder`, `maxPerOrder`, `salesStartAt`, `salesEndAt`, `status` (`ACTIVE` ↔ `INACTIVE` manuel ; ne pas écraser un `SOLD_OUT` vers `ACTIVE` sans stock disponible : vérifier `quantityTotal - quantitySold - quantityReserved > 0`).
- `POST .../ticket-types/:ticketTypeId/duplicate` : optionnel (non prioritaire, à omettre pour rester sobre).

#### `PromoCode` (dans `promo-codes.service.ts`, configuration seulement)

- `GET .../promo-codes` (`OWNER`, `ADMIN`, `STAFF` en lecture) : liste avec `code`, `discountType`, `discountValue`, `maxRedemptions`, `redemptionsCount`, `startsAt`, `endsAt`, `isActive`.
- `POST .../promo-codes` (`OWNER`, `ADMIN`) : `{ code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{3,40}$/), discountType: 'PERCENTAGE' | 'FIXED_AMOUNT', discountValue: int, maxRedemptions?: int >= 1 nullable, startsAt?: datetime | null, endsAt?: datetime | null, isActive?: boolean défaut true }`.
  - Validation `discountValue` : si `PERCENTAGE` → **entier `1..100`** (`OrderPricingService` divise par 100, ce n'est **pas** des basis points) ; si `FIXED_AMOUNT` → entier `1..10_000_000` XOF. Rappel : `FIXED_AMOUNT` supérieur au panier est plafonné à `subtotal` et donne `totalAmount = 0`, ce qui fonctionne grâce au parcours commande gratuite de la Phase 0.
  - `endsAt > startsAt` si les deux présents. Unicité `[eventId, code]` → `409`. Création interdite sur événement `CANCELLED`/`COMPLETED`.
- `PATCH .../promo-codes/:promoCodeId` (`OWNER`, `ADMIN`) : modifier `discountType`, `discountValue` (règles identiques), `maxRedemptions` (**jamais `< redemptionsCount`** actuel, sinon `409`), fenêtres de dates, `isActive` (activer/désactiver : ne supprime jamais un code déjà utilisé par des commandes pour préserver `Order.promoCodeId` et l'historique). `AuditLog`.

### 6.4 Annulation d'un événement publié (`POST .../events/:eventId/cancel`)

Opération financièrement sensible : conçue en deux temps pour éviter toute incohérence et tout cycle de module.

1. **Effet synchrone immédiat (TX unique sous verrou)** dans `EventsService.cancelEvent` :
   - Verrou `Event FOR UPDATE`, `OWNER`/`ADMIN` obligatoire. Si déjà `CANCELLED` → retour idempotent `200` sans nouvel effet. Si `DRAFT` → autoriser `DRAFT → CANCELLED` (aucune commande possible hors `PUBLISHED`, donc simplement `cancelledAt = now` et `AuditLog`).
   - Si `PUBLISHED` : passer `status = CANCELLED`, `cancelledAt = now`. Cela suffit **déjà** à bloquer toute nouvelle commande (`CreateOrderUseCase` exige `EventStatus.PUBLISHED`) et à faire échouer `verifyQrPayload` après passage des billets à `CANCELLED`.
   - Faire expirer/annuler dans la même TX toutes les `Order` `PENDING_PAYMENT` de cet événement (verrouillées dans un ordre déterministe `ORDER BY id` pour éviter les deadlocks avec les webhooks) : transition `PENDING_PAYMENT → CANCELLED`, `cancelledAt = now`, libération `quantityReserved` via `TicketInventoryPort` et libération quota promo via `PromoCodeInventoryPort`, expiration des `Payment` `INITIATED`/`PENDING` locaux et émission `ORDER_CANCELLED_EVENT` par commande (`deduplicationKey` unique). Réutiliser une méthode d'annulation système exportée par `OrdersModule`/`PaymentsModule` (ex. `cancelPendingOrdersForEvent(tx, eventId, reason)`) plutôt que réécrire la libération de stock.
   - Passer les `Ticket` `ACTIVE` (et éventuellement `CHECKED_IN` si l'événement était en cours — choisir `status = CANCELLED` sur tous les `ACTIVE` restants) à `TicketStatus.CANCELLED` pour empêcher tout scan en salle (`WHERE eventId = ... AND status = 'ACTIVE'`).
   - Enqueue Outbox **`event.cancelled`** (`deduplicationKey: 'event.cancelled:' + eventId`, payload `{ eventId }` — aucune donnée sensible).
   - `AuditLog` (`event.cancelled` avec motif).
2. **Traitement différé fiable des remboursements des billets vendus (Outbox)** :
   - **Handler enregistré** de `EVENT_CANCELLED_EVENT` dans `PaymentsModule` (ou `NotificationsModule` pour l'email + service dédié pour les remboursements) : un handler dans `PaymentsModule` (`onModuleInit` → `outbox.on(EVENT_CANCELLED_EVENT, ...)`) traite par petits lots (ex. 20 commandes à la fois et relance le travail en enqueueant un message de continuation `event.cancelled.batch` avec `deduplicationKey` par page/cursor si le volume est grand, ou itère avec pagination par curseur dans l'appel — simple et borné dans le temps).
   - Pour chaque commande de l'événement au statut `PAID` (ou `PARTIALLY_REFUNDED` s'il reste des billets `ACTIVE`/`REFUNDED` à traiter) : appeler la méthode de remboursement de Phase 0 (`requestRefund` / moteur interne) avec une **`idempotencyKey` déterministe** `event-cancel:${eventId}:${orderId}` et `reason = 'Annulation de l'événement par l'organisateur'`, **sans `restock`** (événement annulé → ne pas remettre les billets en vente ; ajouter un flag `restock: false` au moteur de remboursement).
   - Important : les appels `gateway.refund` se font **hors transaction SQL** (chaque remboursement ouvre sa propre TX courte pour préparer et une autre pour appliquer le résultat, exactement comme `requestRefund` standard). Si un appel échoue de façon retryable, l'exception remonte au handler Outbox → le `OutboxWorker` applique son backoff exponentiel et rejoue sans double remboursement grâce à l'`idempotencyKey` unique et à la vérification PSP.
   - Notifications : email individuel d'annulation + confirmation de remboursement (`refund.succeeded` déjà géré) ; le handler de `order.cancelled` ne doit pas envoyer un email trompeur (« vos billets sont annulés mais non remboursés ») en doublon avec `refund.succeeded` : prévoir dans le payload de `ORDER_CANCELLED_EVENT` un indicateur `refundPending: boolean` pour adapter le texte de l'email (inclus dans le payload `ORDER_CANCELLED_EVENT` émis à la commande annulée avant paiement = `false`, et pour les commandes payées si un événement est annulé = email spécifique `event.cancelled` avec mention explicite du remboursement lancé). Règle simple : un seul email clair par cas.

### 6.5 Finalisation automatique des événements terminés

- Petit job `@Cron` (quotidien ou toutes les heures, avec verrou advisory PostgreSQL non bloquant pour éviter les doublons multi-instances — même approche `pg_try_advisory_xact_lock` que le sweeper d'expiration) dans `EventsService` : passe `Event` de `PUBLISHED` à `COMPLETED` lorsque `endsAt < now` (`updateMany` `WHERE status = 'PUBLISHED' AND endsAt < now`). Ne touche ni aux billets ni aux paiements (historique conservé).

**Tests Phase 3** :
- Visibilité catalogue : un événement `DRAFT` ou `PRIVATE` ou d'un organisateur `PENDING_VERIFICATION`/`SUSPENDED` est invisible sur `GET /events` et `GET /events/:id` (404) et non achetable par `POST /orders`. `onlineUrl` absent de `GET /events/:id` et présent dans `GET /orders/:reference` uniquement quand la commande est `PAID`.
- Création → ajout `TicketType` (vérif `quantityTotal < quantitySold` refusé) → ajout `PromoCode` (`PERCENTAGE` 101 refusé, `FIXED_AMOUNT` accepté, `PERCENTAGE` 100 → achat gratuit sans PSP) → publication refusée si organisateur `PENDING_VERIFICATION`, acceptée après `POST /admin/organizers/:id/verify`.
- Concurrence : 2 `PATCH` parallèles de `quantityTotal` sous le niveau vendu/réservé → aucun n'abaisse sous `quantitySold + quantityReserved`, pas de `500` (`23514` jamais remonté brut).
- Annulation d'événement avec commandes `PAID` (10 commandes) et `PENDING_PAYMENT` (5 commandes) → `PENDING_PAYMENT` immédiatement `CANCELLED` avec stock et promo libérés une seule fois ; Outbox `event.cancelled` traité → les 10 commandes passent à `REFUNDED`, `gateway.refund` appelé exactement 10 fois même si le handler Outbox est exécuté deux fois en parallèle (déclencher `runOnce` en concurrence), zéro billet `ACTIVE` restant, emails `.eml` d'annulation/remboursement générés.

---

## 7. Phase 4 — Check-in, participants, transferts limités et sécurisation finale des billets

**Objectif** : permettre le contrôle d'accès physique aux portes (modèle `CheckIn` et statuts `TicketStatus`) de façon strictement atomique, et finaliser la gestion des participants sur `TicketsModule` (pas de nouveau module dédié).

### 7.1 Structure dans `TicketsModule` (services simples, hors `orders`/`payments`)

- Nouveaux fichiers dans `src/modules/tickets/` : `check-in.controller.ts` (préfixe `/events/:eventId/check-in`), `check-in.service.ts`, `attendees.service.ts` (ou méthodes ajoutées à `TicketsService` pour rester compact), `dto/check-in.dto.ts`, `dto/attendee.dto.ts`.
- `TicketsModule` importe `OrganizersModule` (pour `OrganizerAccessService` et `OrganizerRoleGuard`) et continue d'exporter `TicketsService` si nécessaire.

### 7.2 Sécurisation de l'accès aux PDF et aux infos billets

- `GET /tickets/:publicCode` (`getPublicTicketInfo`) : conserver pour l'affichage public minimal existant (aucune PII, `status`, titre événement). Ne pas y ajouter `attendeeName`/`email` (données personnelles protégées).
- `GET /tickets/:publicCode/pdf?token=` : déprécier ; ajouter `Cache-Control: private, no-store` sur les réponses PDF (`StreamableFile` / header posé via `@Header('Cache-Control', 'private, no-store')` sur les deux routes PDF) pour éviter la mise en cache partagée d'un PDF personnel.
- Route recommandée au frontend client : `GET /orders/:reference/tickets/:publicCode/pdf` (Phase 0, authentifiée par `x-order-access-token` ou session propriétaire — adapter la route dans `OrdersController` ou `TicketsController` en `@Public()` avec contrôle manuel dans le use-case pour accepter les deux modes d'authentification de §4.4). Vérifier que `ticket.orderItem.orderId === order.id` (sinon 404) et `ticket.status` ∈ `{ ACTIVE, CHECKED_IN }`.
- Liens présentés dans `GET /orders/:reference` : ajouter au presenter la liste `tickets: Array<{ publicCode, ticketTypeName, status, attendeeName, pdfUrl }>` où `pdfUrl` pointe vers `/api/v1/orders/${reference}/tickets/${publicCode}/pdf` (URL propre sans secret en query).

### 7.3 Nommage et modification des participants (`Ticket.attendee*`)

- À la création de commande (`createOrderSchema`) : accepter en option `attendees?: Array<{ ticketTypeId: uuid, attendeeName: string (2..180), attendeeEmail?: email, attendeePhone?: string(max 30) }>` — complexité de correspondance aux quantités à éviter. **Plus simple et robuste** : laisser `POST /orders` inchangé (ou n'accepter que `attendeeName` par ligne d'item plus tard) et utiliser un endpoint post-achat sur chaque billet, comme ci-dessous, pendant que l'émission initiale du PDF affiche `order.buyerName` (comportement actuel conservé par défaut).
- `PATCH /tickets/:publicCode/attendee` :
  - Accès (`@Public()` au guard de session global, contrôle fin dans le service) : soit `x-order-access-token` valide sur la commande liée, soit session d'un `User` propriétaire de la commande (`order.userId === user.id`), soit membre `OWNER`/`ADMIN` de l'organisateur de l'événement.
  - Entrée Zod : `{ attendeeName?: string(2..180), attendeeEmail?: email|null, attendeePhone?: string(max 30)|null }` (au moins un champ).
  - Garde : `Ticket.status === ACTIVE` et `checkedInAt` nul → sinon `409 TICKET_NOT_EDITABLE` (un billet déjà scanné ou remboursé n'est plus renommable).
  - Mise à jour des champs `attendee*` en base, puis **régénération propre du PDF sans changer le QR** :
    - Grâce à `tickets/<publicCode>.qr.png` sauvegardé en Phase 0 (§3.6), lire l'image QR existante via `storage.read`, reconstruire le PDF avec `attendeeName ?? order.buyerName` (fallback sur le nom de l'acheteur quand `attendeeName` est null) et l'écraser à la même clé `ticket.pdfStorageKey` via `storage.save` (`LocalStorageService.save` doit bien écraser le fichier existant — vérifier et utiliser une écriture atomique temp+rename si nécessaire).
    - Ne **jamais** régénérer `qrTokenHash` ni `rawToken` : l'ancien QR imprimé et le nouveau PDF ont exactement le même QR valide.
  - Mettre à jour `buildTicketPdf` pour afficher `attendeeName` (repli `buyerName`) et conserver `order.buyerName` comme « Acheteur » en petit texte pour traçabilité.

### 7.4 Check-in — endpoints et algorithme transactionnel strict

Contrôleur `CheckInController` (`@Controller('events/:eventId/check-in')`) : toutes les routes exigent une session (`User` authentifié, pas `@Public()`) et un membership `ACTIVE` sur **l'organisation propriétaire de `:eventId`** via `OrganizerAccessService` (et non uniquement `role` global) avec les rôles indiqués.

#### `POST /events/:eventId/check-in/scan`

- Rôles autorisés : `OWNER`, `ADMIN`, `STAFF`, `CHECKIN_AGENT` (tous doivent appartenir à l'organisation de cet `eventId`).
- Throttling : prévoir un bucket dédié `@Throttle({ default: { limit: 300, ttl: 60_000 } })` pour ne pas bloquer un agent qui scanne rapidement à l'entrée (et vérifier la clé de throttling).
- Entrée Zod : `z.strictObject({ qr: z.string().min(1).max(512).optional(), publicCode: z.string().max(40).optional(), token: z.string().min(20).max(128).optional(), gateName: z.string().trim().max(120).optional(), deviceIdentifier: z.string().trim().max(180).optional() })` avec `superRefine` exigeant soit `qr` (JSON brut du QR scanné), soit le couple (`publicCode` + `token`). Si `qr` fourni : `JSON.parse` sécurisé (dans `try/catch`), validation Zod stricte `{ v: z.literal(1), code: z.string(), token: z.string() }` (ou refus propre `INVALID_QR_FORMAT`).
- Algorithme du service `CheckInService.scan` :
  1. Charger l'`Event` (`id = eventId`, avec `organizerId`) et vérifier l'habilitation (faite par guard/service d'accès). Vérifier que l'événement n'est pas `CANCELLED` (sinon refus `EVENT_CANCELLED`, et log si billet trouvé).
  2. Extraire `code` (`publicCode`) et `token` (`rawToken`). Si format JSON invalide → réponse `200` `{ result: CheckInResult.REJECTED, reason: 'INVALID_QR_FORMAT' }` **sans ligne `CheckIn`** (car `CheckIn.ticketId` est obligatoire non nullable et qu'aucun billet ne peut être identifié).
  3. Rechercher `Ticket` par `publicCode = code` (lecture hors verrou initiale acceptable car on ne prend ensuite la décision que sous verrou) :
     - Si introuvable ou `sha256(token)` différent de `ticket.qrTokenHash` (`timingSafeEqual` via `safeEqualHash` existant — **même traitement pour code inconnu et token faux** côté message pour ne pas révéler quels `publicCode` ont un token deviné, bien que `publicCode` soit sur le billet) → si `ticket` existe on peut logger un `CheckIn` `REJECTED` (`reason: 'TOKEN_MISMATCH'`) pour audit des tentatives de falsification ; sinon `200 { result: 'REJECTED', reason: 'INVALID_CREDENTIALS' }` sans ligne `CheckIn`.
  4. Cas où `ticket` est authentifié (token QR valide) — vérification de contexte avant transition :
     - `ticket.eventId !== event.id` → créer un `CheckIn` `REJECTED` avec `eventId = event.id` (événement où le scan a lieu), `ticketId = ticket.id`, `scannedByUserId`, `gateName`, `deviceIdentifier` (l'index `CheckIn` sur `eventId` reste cohérent), réponse `{ result: 'REJECTED', reason: 'WRONG_EVENT', expectedEventId: ticket.eventId }`.
  5. **Transition atomique du billet (`ACTIVE → CHECKED_IN`) par `updateMany` conditionnel** (garantit l'unicité physique même avec N serveurs et N scans simultanés sans verrou long) :
     ```ts
     const updated = await this.prisma.withTransaction(async (tx) => {
       const res = await tx.ticket.updateMany({
         where: { id: ticket.id, status: TicketStatus.ACTIVE, eventId: event.id },
         data: {
           status: TicketStatus.CHECKED_IN,
           checkedInAt: new Date(),
           checkedInByUserId: user.id,
         },
       });
       if (res.count === 1) {
         await tx.checkIn.create({
           data: { eventId: event.id, ticketId: ticket.id, scannedByUserId: user.id, result: CheckInResult.ACCEPTED, gateName, deviceIdentifier },
         });
         return { result: CheckInResult.ACCEPTED };
       }
       // Échec de la garde : statut réel relu DANS la même TX
       const fresh = await tx.ticket.findUniqueOrThrow({ where: { id: ticket.id }, select: { status: true, checkedInAt: true } });
       const result = fresh.status === TicketStatus.CHECKED_IN ? CheckInResult.ALREADY_USED : CheckInResult.REJECTED;
       await tx.checkIn.create({ data: { eventId: event.id, ticketId: ticket.id, scannedByUserId: user.id, result, gateName, deviceIdentifier } });
       return { result, currentStatus: fresh.status, firstCheckedInAt: fresh.checkedInAt };
     });
     ```
     - Tout est atomique : la ligne `CheckIn` `ACCEPTED` n'est insérée que si `Ticket` est réellement passé de `ACTIVE` à `CHECKED_IN` par cette transaction. Même en cas de crash entre les deux requêtes SQL, le rollback de TX annule les deux.
  6. Réponse `200` (succès HTTP métier pour les 3 résultats, ce qui évite de remplir les logs d'erreurs 4xx pour un simple « billet déjà scanné » ; les refus d'accès guard restent en `401`/`403` et format invalide JSON en `400` seulement si schéma structurel refusé — préciser et documenter dans Swagger) :
     - `ACCEPTED` : `{ result, publicCode, ticketName, attendeeName (ou buyerName masqué partiellement si souhaité — montrer le nom complet à l'agent autorisé du contrôle est utile), checkedInAt }`.
     - `ALREADY_USED` : `{ result, reason: 'ALREADY_USED', publicCode, previousCheckedInAt: firstCheckedInAt }` (utile à l'agent pour comparer avec l'heure de première entrée).
     - `REJECTED` : `{ result, reason: 'TICKET_' + currentStatus ('REFUNDED'|'CANCELLED') | 'EVENT_CANCELLED', publicCode }`.

#### Endpoints complémentaires de contrôle d'accès

- `GET /events/:eventId/check-in/stats` (rôles `OWNER`, `ADMIN`, `STAFF`, `CHECKIN_AGENT`) : agrégats `groupBy` sur `Ticket` par `status` pour `eventId` + `totalTickets` → `{ total, active, checkedIn, refunded, cancelled, checkInRate }` (rapide via `@@index([eventId, status])`).
- `GET /events/:eventId/check-in/logs` (rôles `OWNER`, `ADMIN`, `STAFF`, `CHECKIN_AGENT`) : historique paginé (`page`, `limit <= 100`) des `CheckIn` de l'événement, filtres `result` (`ACCEPTED`/`ALREADY_USED`/`REJECTED`), `gateName`, `scannedByUserId`, `q` (filtre sur `ticket.publicCode`), tri `scannedAt desc`, avec `publicCode` du billet et nom/prénom/email de l'agent (`scannedBy`). Index `[eventId, scannedAt]` déjà prévu au schéma.
- `GET /events/:eventId/attendees` (rôles `OWNER`, `ADMIN`, `STAFF` — **pas** `CHECKIN_AGENT` pour protéger les emails/téléphones des participants en masse) : liste paginée des billets (`publicCode`, `ticketName`, `attendeeName`, `attendeeEmail`, `attendeePhone`, `status`, `checkedInAt`, `orderReference`, `orderBuyerEmail`), filtres `status`, `ticketTypeId`, `q` (recherche sur `publicCode` / `attendeeName` / `order.buyerEmail`).
- `GET /events/:eventId/attendees/export.csv` (rôles `OWNER`, `ADMIN` — export CSV complet réservé aux gestionnaires, `@Throttle` 10/min) : génère un CSV UTF-8 avec BOM (`\uFEFF`) téléchargeable (`text/csv; charset=utf-8`, `Content-Disposition: attachment; filename="attendees-<eventId>.csv"`), échappé contre les injections de formules tableur (préfixer d'une apostrophe `'` toute cellule texte commençant par `=`, `+`, `-`, `@`). Streaming ou limite raisonnable (ex. 50 000 lignes paginées en interne par lots SQL `take`/`skip` ou curseur `id` pour ne pas charger toute la RAM d'un coup).

**Tests Phase 4** :
- **Concurrence check-in sur `eventflow_test`** : 20 `POST /events/:eventId/check-in/scan` parallèles avec le même payload QR, répartis sur 2 `gateName` différents et 2 comptes `CHECKIN_AGENT` différents → exactement **1** réponse `ACCEPTED`, exactement **19** réponses `ALREADY_USED`, exactement **1** ligne `CheckIn` `ACCEPTED` en base, `Ticket.status === CHECKED_IN` et `checkedInByUserId` égal à l'unique gagnant.
- Sémantique token QR dans les tests : comme `rawToken` n'est pas en base, les tests d'intégration doivent récupérer le `rawToken` soit en le lisant depuis le PDF généré (non trivial) soit en interceptant `TicketsService.buildTicketPdf` / le générateur QR via `jest.spyOn` pour capturer le `qrPayload.token` à l'émission dans le test (recommandé : `jest.spyOn` sur la méthode privée via cast ou exposer un hook de test propre — simple et déterministe). Une fois capturé, reconstruire `JSON.stringify({ v: 1, code: publicCode, token })`.
- Autres cas : même QR sur un autre événement du même organisateur → `REJECTED` `WRONG_EVENT` ; agent d'une **autre** organisation → `403` ; `STAFF` et `CHECKIN_AGENT` autorisés à scanner mais `CHECKIN_AGENT` reçoit `403` sur `/attendees` et `/attendees/export.csv` ; billet `REFUNDED` → `REJECTED` (`REJECTED` sans changement de `Ticket.status`) ; `?token=` avec mauvais token → `401`.
- Participants : `PATCH /tickets/:publicCode/attendee` par titulaire (`x-order-access-token`) change le nom, régénère le PDF à la même `pdfStorageKey` avec le **même QR valide** (scan après renommage → `ACCEPTED` au premier scan) ; tentative de renommage après check-in → `409`.

---

## 8. Phase 5 — Reversements organisateurs (`Payout`) et reporting financier

**Objectif** : permettre à un organisateur de suivre son solde net et de demander un reversement vers son compte Wave / Orange Money, avec protection absolue contre le double reversement, même sans automatisation PSP complète en V1.

### 8.1 Constats de conception sur le modèle et l'API Bictorys

- `PaymentGateway` n'expose que `createCharge`, `getTransaction`, `refund` : **aucune méthode de transfert (`transfer` / `payout` / disbursement)** n'existe aujourd'hui.
- Le modèle `Payout` n'a pas de lien vers les `Order` couvertes par le reversement. Sans lien (ou marqueur) en base, deux demandes de payout consécutives recalculeraient le même solde et paieraient deux fois la même vente.
- **Approche recommandée en 2 sous-lots** :
  - **5a (V1 livrable de façon fiable)** : solde éligible calculé en base, demande de payout par `OWNER`, validation/exécution par un admin plateforme (ou exécution manuelle Wave/OM par l'équipe finance avec saisie de la référence de transfert), machine à états complète, audit, emails. Aucune dépendance aux droits « disbursement » Bictorys.
  - **5b (automatisation PSP)** : exécution automatique du transfert via l'API de payout Bictorys **uniquement si** le compte Bictorys du client dispose de cette fonctionnalité et des endpoints documentés. Se branche derrière un nouveau port sans changer `PayoutsService`.

### 8.2 Schéma Prisma — migration additive pour empêcher le double reversement

- Ajouter sur `Order` : `payoutId String? @db.Uuid` + relation `payout Payout? @relation(fields: [payoutId], references: [id], onDelete: SetNull)` et sur `Payout` : `orders Order[]`. Ajouter un index partiel dans le `migration.sql` complété manuellement (comme les index partiels existants) : `CREATE INDEX "Order_unpaid_for_payout_idx" ON "Order"("organizerId" ...) ` — attention `Order` n'a **pas** de colonne `organizerId` (elle passe par `Order.event.organizerId`) ! Donc pour sélectionner les commandes d'un organisateur efficacement sans jointure coûteuse répétée, choisir l'une de ces deux options propres :
  - **Option A (recommandée)** : table de jointure explicite `PayoutItem` (`payoutId`, `orderId` unique, `grossAmount`, `commissionAmount`, `refundedAmount`, `netAmount`, `@@id([payoutId, orderId])` ou `@@unique([orderId])` + `@@index([payoutId])`). Unicité globale sur `orderId` (`@unique`) → **une commande ne peut appartenir à un seul `Payout`** garanti par PostgreSQL, calcul figé ligne par ligne, traçabilité parfaite de la composition d'un reversement, et libération triviale en supprimant les `PayoutItem` si le payout est annulé avant traitement PSP.
  - Recommander l'**Option A (`PayoutItem`)** : plus propre que de dupliquer `organizerId` sur `Order`, entièrement cohérent avec les relations Prisma existantes, et le solde disponible se calcule sans risque d'oubli de filtre.

### 8.3 Règles de calcul du solde (`PayoutsService`)

- **Base d'éligibilité** : commandes de l'organisateur dont `status` ∈ `{ PAID, PARTIALLY_REFUNDED, REFUNDED }` (seules les commandes effectivement payées comptent ; jamais `PENDING_PAYMENT`/`CANCELLED`/`EXPIRED`) et ayant au moins un `Payment` en statut `SUCCEEDED` (ou `PARTIALLY_REFUNDED`) pour couvrir les cas où `Order.status` a bougé.
- **Montant net d'une commande** :
  - `encaisse` = somme des `Payment.amount` au statut `SUCCEEDED` ou `PARTIALLY_REFUNDED` moins `PARTIALLY_REFUNDED` ? Attention : quand un `Payment` passe à `PARTIALLY_REFUNDED` puis `REFUNDED`, son `amount` d'origine reste le montant brut encaissé. Utiliser une formule unique et non ambiguë :
    - `brutEncaisse` = somme des `Payment.amount` des paiements ayant abouti au moins une fois (`status` ∈ `{ SUCCEEDED, PARTIALLY_REFUNDED, REFUNDED }` — un paiement remboursé après coup reste une entrée d'argent initiale compensée par la ligne de remboursement juste en dessous).
    - `rembourse` = somme des `Refund.amount` au statut `SUCCEEDED` pour cette commande.
    - `commission` = `Order.commissionAmount` (snapshot figé Phase 0) × proportion non remboursée (pour éviter que la plateforme garde une commission sur des billets remboursés : `commissionNette = commission - floor(commission * rembourse / totalAmount)`).
    - `netCommande = max(0, brutEncaisse - rembourse - commissionNette)` (en XOF entiers, arrondi explicite `Math.floor`/`Math.round` testé unitairement).
- **Solde disponible** = somme des `netCommande` des commandes de l'organisateur qui ne figurent dans aucune ligne `PayoutItem` rattachée à un `Payout` au statut `PENDING`, `PROCESSING` ou `SUCCEEDED` (les `Payout` `CANCELLED` ou `FAILED` définitivement libèrent leurs `PayoutItem` — ou plutôt on conserve les `PayoutItem` et on filtre par `payout.status IN ('PENDING','PROCESSING','SUCCEEDED')` dans le calcul du solde, ce qui évite toute suppression physique ! **Cette règle de filtrage par statut du payout parent est encore plus simple et sûre que de supprimer des lignes**).
- Seuil minimal de demande : `PAYOUT_MIN_AMOUNT_XOF` (ex. `1000` XOF par défaut, validé Zod via config).
- Gel des fonds en attente : les montants liés à des `Payout` `PENDING` ou `PROCESSING` sont déjà exclus du solde disponible (c'est la raison d'être du filtre ci-dessus) ; au `FAILED` non retryable ou `CANCELLED`, le montant redevient automatiquement disponible sans aucun script de compensation.

### 8.4 Structure et endpoints (`src/modules/payouts/`)

- Module simple `PayoutsModule` : `payouts.module.ts`, `organizer-payouts.controller.ts` (`/organizers/:organizerId/payouts`), `admin-payouts.controller.ts` (`/admin/payouts`), `payouts.service.ts`, `payout-processor.service.ts` (traitement cron/Outbox), `payout-gateway.port.ts` (interface d'automatisation 5b, séparée de `PaymentGateway`).

| Méthode & route | Accès | Règles |
| --- | --- | --- |
| `GET /organizers/:organizerId/payouts/balance` | `OWNER`, `ADMIN` | `{ currency: 'XOF', grossEncaisse, totalRefunded, commissionAmount, netEarned, inTransit (PENDING+PROCESSING), paidOut (SUCCEEDED), availableBalance }` (tout entier XOF). |
| `GET /organizers/:organizerId/payouts` | `OWNER`, `ADMIN` | Liste paginée des `Payout` de l'organisation, filtre `status` optionnel. |
| `GET /organizers/:organizerId/payouts/:payoutId` | `OWNER`, `ADMIN` | Détail du `Payout` + composition (`PayoutItem` avec `order.reference` — vérifier `payout.organizerId === organizerId` anti-IDOR). |
| `POST /organizers/:organizerId/payouts` | `OWNER` uniquement, `Idempotency-Key` obligatoire | Body Zod : `{ amount?: number int positive (si omis : solde disponible maximal), destinationPhone: string, destinationProvider: 'WAVE' \| 'ORANGE_MONEY' }`. Normalisation téléphone Sénégal : accepter `+221XXXXXXXXX`, `00221XXXXXXXXX` ou `XXXXXXXXX` (9 chiffres commençant par `7`) et stocker au format canonique `+221XXXXXXXXX` (regex finale `^\+221[0-9]{9}$`). Vérifier `Organizer.status === ACTIVE` (pas de versement vers une org suspendue). |
| `POST /organizers/:organizerId/payouts/:payoutId/cancel` | `OWNER` (uniquement tant que `status === PENDING` et non approuvé) | `PENDING → CANCELLED` sous `updateMany` conditionnel → remet immédiatement les fonds dans le solde disponible (par le filtre de statut). `AuditLog`. |
| `GET /admin/payouts` | `platformRole = ADMIN` | Liste globale filtrable par `status`, `organizerId`. |
| `POST /admin/payouts/:id/approve` | `platformRole = ADMIN` | `PENDING → PROCESSING` (claim atomique `updateMany` `WHERE status = PENDING` — `count === 1` sinon `409`). En V1 manuel : marque comme approuvé/prêt au virement. En 5b auto : déclenche l'appel au `PayoutGatewayPort` **hors TX** (ou via Outbox `payout.approved` avec handler enregistré dans `PayoutsModule` — recommander le déclenchement via Outbox interne `payout.approved` avec handler enregistré pour sortir proprement de la requête HTTP). |
| `POST /admin/payouts/:id/mark-succeeded` | `platformRole = ADMIN` | Pour exécution manuelle V1 : body `{ providerReference: string (1..180) }` → `status = SUCCEEDED`, `providerReference` (unique → `409` si la référence est déjà utilisée sur un autre payout, anti double saisie !), `processedAt = now`, `AuditLog` + email à l'organisateur. Uniquement depuis `PENDING` ou `PROCESSING`. |
| `POST /admin/payouts/:id/fail` | `platformRole = ADMIN` | Body `{ failureReason: string (3..500) }` → `status = FAILED` (`processedAt = now`), `failureReason`, `AuditLog` + email à l'organisateur. Les fonds redeviennent immédiatement éligibles à une nouvelle demande. |

- **Création atomique d'un `Payout` (`POST /organizers/:organizerId/payouts`)** :
  1. Vérifier `Idempotency-Key` → `idempotencyKey` DB = `payout:${organizerId}:${sha256(headerKey).slice(0,32)}` (ou stocker la clé brute normalisée préfixée ≤ 180 chars ; la version hashée évite tout problème de caractères et garantit l'unicité par organisation). Recherche préalable rapide : si `Payout` existe déjà avec cette clé → retourner le `Payout` existant (200) sans rien recréer.
  2. TX : verrou `SELECT id FROM "Organizer" WHERE id = $1::uuid FOR UPDATE` (sérialise toutes les demandes de payout d'une même organisation : la concurrence entre 2 demandes simultanées est **complètement éliminée** par ce seul verrou de ligne `Organizer`). Rejouer le check d'unicité `idempotencyKey` sous verrou.
  3. Recalculer le `availableBalance` **dans la TX sous ce verrou** et sélectionner les commandes éligibles (triées `createdAt asc, id asc`, pagination/limite de sécurité ex: 10 000 lignes max par payout — au-delà, demander plusieurs payouts) jusqu'à couvrir `amount` demandé (si `amount` demandé > `availableBalance` → `409 INSUFFICIENT_PAYOUT_BALANCE` avec `details: { availableBalance }` ; si `amount` demandé < `PAYOUT_MIN_AMOUNT_XOF` → `400`).
  4. Décider comment traiter les commandes dont le `netCommande` dépasse partiellement un `amount` demandé non multiple : **recommandation simplificatrice et exacte** — n'inclure que des commandes entières et fixer `Payout.amount = somme exacte des netAmount des commandes sélectionnées` (en ignorant la demande partielle ou en refusant tout `amount` explicite différent de la sélection : plus simple — accepter seulement `{ mode: 'ALL_AVAILABLE' }` ou `{ orderIds: [...] }` optionnel, sinon payout intégral du solde disponible). Pour éviter toute approximation au XOF près et tout litige comptable, **recommandation V1 stricte** : le payout porte sur un ensemble fermé de commandes entières (par défaut toutes les commandes éligibles dont `netCommande > 0`), et `Payout.amount` est la somme exacte de ces commandes. L'API peut néanmoins accepter `orderIds` optionnels (sous-ensemble non déjà payé) ou prendre tout le solde si `orderIds` absent ; si `amount` est fourni par le client, ne l'accepter que s'il égale la somme exacte d'un sous-ensemble valide, sinon exiger `orderIds`. Documenter clairement ce choix pour le frontend.
  5. Créer `Payout` (`status = PENDING`, `amount`, `currency = 'XOF'`, `destinationPhone`, `destinationProvider`, `idempotencyKey`) et les lignes `PayoutItem` (`grossAmount`, `commissionAmount`, `refundedAmount`, `netAmount`) dans la même TX (`P2002` sur `PayoutItem.orderId` rattrapé en `409` de concurrence si jamais deux transactions lisaient hors verrou — ici le verrou `Organizer` l'empêche déjà).
  6. `AuditLog` (`payout.created`).

### 8.5 Sous-lot 5b — Automatisation du transfert PSP (optionnelle selon capacités Bictorys)

- Vérifier dans la documentation/compte Bictorys du client si une API de transfert (« transfer », « payout », « disbursement ») Wave et Orange Money est disponible et autorisée. **Ne rien coder d'aveugle** contre des endpoints supposés.
- Port `PayoutGatewayPort` : `createPayoutTransfer({ payoutId, amount, currency, phone, provider, idempotencyKey })` et `getPayoutTransfer(providerReference)` → `{ status: 'pending' | 'succeeded' | 'failed', failureReason?: string }`. Adapter `BictorysPayoutAdapter` (timeout `AbortSignal.timeout` comme `bictorys.client.ts`, secrets dédiés éventuels `BICTORY_PAYOUT_API_KEY` dans `env.validation.ts` optionnels, `.env.example` mis à jour sans valeur réelle) + `FakePayoutAdapter` (utilisé uniquement si `PAYMENT_DRIVER === 'fake'`).
- Traitement via handler Outbox enregistré dans `PayoutsModule` sur `payout.approved` (payload `{ payoutId }`, `deduplicationKey: 'payout.approved:' + payoutId`) :
  - Lire `Payout` ; si déjà `SUCCEEDED` ou `CANCELLED` ou `FAILED` → finir immédiatement (idempotence).
  - Appel `createPayoutTransfer` hors TX avec `idempotencyKey` stable du `Payout` (jamais nouvel identifiant à chaque retry — c'est ce qui empêche le double débit PSP).
  - Si succès immédiat → `SUCCEEDED` (`providerReference`, `processedAt`). Si en attente → rester `PROCESSING` et compter sur la réconciliation cron (`@Cron(EVERY_MINUTE)` sur les `Payout` `PROCESSING` plus vieux que 2 min via `getPayoutTransfer`, sous verrou `Payout FOR UPDATE` à l'écriture) et/ou un webhook dédié (si Bictorys le fournit : vérification de signature + re-vérification obligatoire par `getPayoutTransfer` avant `SUCCEEDED`, mêmes exigences `secretVerified` + `apiVerified` que pour les paiements, stockage dans `WebhookEvent` avec `provider` `BICTORYS` et `externalEventId` préfixé `payout:` pour ne pas entrer en collision avec les transactions de vente).
  - Ne jamais libérer les fonds automatiquement après un timeout réseau ambigu sans interroger `getPayoutTransfer` (le transfert a pu être accepté côté PSP).

### 8.6 Emails et reporting financier organisateur

- Ajouter handlers enregistrés dans `NotificationsService` (ou module notifications) pour `payout.succeeded` et `payout.failed` (si émis via Outbox ; sinon appel direct `MailerPort` dans les transitions — choisir l'Outbox `payout.succeeded` / `payout.failed` avec handlers enregistrés dans `PayoutsModule` déléguant à un service d'envoi d'emails exposé par `NotificationsModule` pour réutiliser les templates, **et enregistrer ces handlers dans la même PR que l'émission**).
- Reporting simple dans `PayoutsModule` ou `OrganizersModule` : `GET /organizers/:organizerId/analytics/summary` (`OWNER`, `ADMIN`, `STAFF`) → période `from`/`to` (défaut 30 derniers jours) → `{ ordersPaidCount, ticketsSold, grossRevenue, refundedAmount, commissionAmount, netRevenue }` agrégé en SQL (`prisma.order.aggregate` + `groupBy` sur `Order` de l'organisation via `event.organizerId`), utile au tableau de bord organisateur sans créer un module `analytics` séparé.

**Tests Phase 5** :
- Unitaires : formules `netCommande` / commission nette après remboursement partiel, normalisation téléphone Sénégal (`77...`, `+22177...`, `0022177...` → `+22177...`, rejet format invalide), arithmétique en entiers XOF.
- Intégration `eventflow_test` : 20 `POST /organizers/:id/payouts` parallèles par `OWNER` → **une seule** demande non nulle créée (les autres échouent en `409` solde insuffisant ou retournent le même `Payout` si même `Idempotency-Key`), somme des `Payout.amount` en `PENDING`/`PROCESSING`/`SUCCEEDED` ≤ solde net éligible. Un payout `CANCELLED` ou `FAILED` recrédite immédiatement `availableBalance`. `providerReference` dupliqué au `mark-succeeded` → `409` (jamais 500). `STAFF`/`ADMIN` organisateur ne peuvent pas créer de payout (`403`) ; `OWNER` d'une autre org reçoit `403`. Calcul de solde exact après commandes payées + remboursement partiel + remboursement total.

---

## 9. Phase 6 — Durcissement production, OpenAPI, maintenance et observabilité

**Objectif** : rendre l'ensemble exploitable en production multi-instances, correctement documenté et maintenable dans le temps. (Plusieurs points transverses s'appliquent dès qu'ils deviennent pertinents dans les phases précédentes.)

### 9.1 Mailer SMTP de production (`@nestjs/mail`)

- Installer `@nestjs/mail@1.0.1` (peer `@nestjs/common` `^11 || ^12` vérifié) :
  ```bash
  npm i @nestjs/mail@1.0.1
  ```
- Créer `SmtpMailerService` implémentant `MailerPort` dans `src/modules/notifications/`, et sélectionner l'implémentation de `MAILER_PORT` dans `NotificationsModule` via une factory pilotée par `ConfigService` :
  - `MAIL_DRIVER=dev` (défaut hors prod) → `DevMailerService` actuel (fichiers `.eml` + `.html` dans `STORAGE_DIR`, pratique en local et en test).
  - `MAIL_DRIVER=smtp` → `MailerService` de `@nestjs/mail` (SMTP host/port/secure/auth `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` ex. `"EventFlow <no-reply@votre-domaine.sn>"`).
  - Validation dans `src/config/env.validation.ts` : si `MAIL_DRIVER=smtp`, `SMTP_HOST` et `MAIL_FROM` obligatoires (`superRefine`) ; en `NODE_ENV=production`, recommander d'exiger `MAIL_DRIVER=smtp` (ou au minimum logger un `Logger.error` très visible au bootstrap si `MAIL_DRIVER=dev` en prod — prévoir la même fermeté que `PAYMENT_DRIVER=fake` si le produit exige un envoi réel). Mettre à jour `.env.example` avec des placeholders sans secrets et documenter dans `README.md` la configuration SPF/DKIM/DMARC du domaine d'expédition.

### 9.2 Stockage PDF multi-instances (`StoragePort`)

- En production multi-instances (conteneurs/VM), `LocalStorageService` écrit sur le disque local de l'instance qui génère le PDF : un `GET .../pdf` tombant sur une autre instance renverrait 404 (`pdfStorageKey` existe en base mais pas le fichier local). De même, les pièces jointes email envoyées par le worker d'une autre instance liraient un fichier absent.
- Étendre `StoragePort` (`save`, `read`, `exists` + ajouter `delete?(key: string): Promise<void>` si utile au nettoyage) et ajouter une implémentation objet compatible S3 (via `@nestjs/storage` first-party si son API colle, sinon un adaptateur S3 direct minimal derrière notre `STORAGE_PORT` existant — aucun appelant ne change car `TicketsService` et `NotificationsService` passent déjà par `STORAGE_PORT`).
- Sélection par env `STORAGE_DRIVER=local|s3` (défaut `local` hors prod ; variables `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` validées par Zod uniquement quand `STORAGE_DRIVER=s3`, jamais de valeurs réelles dans `.env.example` ni de log des secrets). Vérifier `transformIgnorePatterns` Jest si `@nestjs/storage` tire des modules ESM.

### 9.3 Verrous multi-instances des tâches planifiées (`@nestjs/schedule`)

- Déjà sûrs par conception : `OutboxWorker` (`FOR UPDATE SKIP LOCKED` + statut `PROCESSING` atomique), `PaymentsService` transitions (`Order FOR UPDATE` + clés d'idempotence), sweeper d'expiration (`pg_try_advisory_xact_lock`).
- Optimisations recommandées pour éviter les appels réseau en double quand N instances déclenchent le même cron à la même seconde :
  - `PaymentsReconciliationService` (poll Bictorys et retry webhooks), job `EventsService` (`PUBLISHED → COMPLETED`), jobs de purge de maintenance : envelopper le corps du job dans un verrou advisory PostgreSQL non bloquant partagé (helper `withAdvisoryLock(lockName, fn)` basé sur `pg_try_advisory_lock` + `pg_advisory_unlock` en `finally` sur une connexion dédiée ou `pg_advisory_xact_lock` en TX selon le type — utiliser `pg_try_advisory_lock` session-level sur une connexion pg dédiée avec `finally` fiable, ou `@nestjs/locks` si préféré avec le client Redis déjà présent). Réutiliser un seul mécanisme cohérent dans `src/infrastructure/locks/`.

### 9.4 Proxy de confiance, CORS, logs et sécurité HTTP

- **Trust proxy (`src/bootstrap.ts`)** : vérifier/configurer `app.set('trust proxy', ...)` piloté par `TRUST_PROXY` (booléen ou nombre de hops, défaut `false` en local, `1` derrière un load balancer unique). Sans cela, `req.ip` vaut l'IP du proxy et le `ThrottlerGuard` (stockage Redis) applique la limite globale à **tous** les utilisateurs confondus ; inversement, un `trust proxy = true` aveugle laisse usurper `X-Forwarded-For` (d'où une valeur numérique de hops précise).
- **CORS** : vérifier dans `bootstrap.ts` que l'origine est limitée à une liste blanche `CORS_ORIGINS` en production (pas `*`), `credentials: true` uniquement si cookies de session activés avec cette liste stricte.
- **Redaction des logs** : s'assurer que `HttpLoggingInterceptor` et le logger maison (`src/infrastructure/logger/`) masquent `authorization`, `cookie`, `set-cookie`, `x-order-access-token` et le paramètre de query `token` (`req.query` / URL masquée avant log). Vérifier que les URLs loguées (`originalUrl`) sont nettoyées de `?token=...` tant que l'ancienne route PDF existe.
- **Rate limiting par audience** : vérifier que `POST /auth/login`, `/auth/forgot-password`, `/auth/register` ont des limites strictes (déjà prévu `@Throttle` 5/min), que `POST .../check-in/scan` a un plafond adapté à un usage terrain intensif (300/min), et que les routes publiques de lecture (`GET /events`) ont un plafond raisonnable (ex. 120/min) configurables par `THROTTLE_*` existants.

### 9.5 OpenAPI / Swagger (`/docs`)

- `@nestjs/swagger` `12.2.0` est déjà installé et branché dans `src/main.ts` (`.addBearerAuth()` + schéma API key `x-order-access-token` déjà déclarés).
- Problème actuel : les contrôleurs utilisent des schémas Zod inline `@Body({ schema })` et des interfaces TypeScript non décorées → `SwaggerModule.createDocument` génère des schémas de requête/réponse vides.
- Solution selon Nest 12 (`https://docs.nestjs.com/openapi/introduction.md` et doc `@nestjs/swagger` 12 installée) :
  - Utiliser le support natif Zod / génération de schémas de `@nestjs/swagger` 12 (par ex. décorateur `@ApiBody` / utilitaire de conversion de schémas Zod fourni par la librairie — vérifier l'export exact dans `node_modules/@nestjs/swagger` avant d'ajouter toute dépendance externe de conversion).
  - Ajouter `@ApiTags`, `@ApiOperation`, `@ApiResponse` (notamment les erreurs `400`/`401`/`403`/`404`/`409` avec leur schéma `{ statusCode, code, message, timestamp, path, requestId }`) et `@ApiSecurity('order-access-token')` sur les routes utilisant l'en-tête de commande invité.
  - Regrouper par tags : `auth`, `events`, `categories`, `orders`, `payments`, `refunds`, `tickets`, `check-in`, `organizers`, `payouts`, `admin`, `health`, `webhooks`.
- Garder `/docs` fermé en production par défaut (comportement actuel `options.swaggerEnabled || !options.isProduction` conservé ; documenter `SWAGGER_ENABLED` dans `.env.example`).

### 9.6 Hygiène des données, rétention et sauvegardes

- Sans purge, `OutboxEvent`, `WebhookEvent`, `AuthToken`, `AuthSession` et `CheckIn` grossissent indéfiniment. Ajouter un job de maintenance planifié (`@Cron` quotidien à heure creuse, verrou advisory non bloquant) dans `src/infrastructure/maintenance/` :
  - `OutboxEvent` : suppression des lignes `PUBLISHED` de plus de 30 jours (par lots `take: 1000` pour ne pas verrouiller longtemps les tables) ; conserver les `FAILED` au moins 90 jours pour investigation (alerte log `warn` si `count(FAILED)` > seuil).
  - `AuthToken` : suppression des jetons expirés depuis plus de 7 jours ou consommés depuis plus de 7 jours.
  - `AuthSession` : suppression des sessions expirées (`expiresAt < now - 7 jours`) ou révoquées depuis plus de 30 jours.
  - `WebhookEvent` : minimisation/rétention du `payload` JSON brut contenant des métadonnées de transactions personnelles (anonymiser/purger les champs non nécessaires ou supprimer les `WebhookEvent` `PROCESSED` de plus de 90 jours après archivage comptable si nécessaire, en conservant `provider`, `externalEventId`, `eventType`, `status`, `receivedAt`, `processedAt` via un script de purge des seuls `payload` ou suppression contrôlée — attention `paymentId` FK `SET NULL` : la suppression est sans risque pour `Payment`).
- Sauvegardes PostgreSQL : documenter la stratégie d'hébergement (PITR / sauvegardes quotidiennes chiffrées, test de restauration périodique sur une base jetable distincte d'`eventflow_db` et `eventflow_test`).

---

## 10. Séquencement recommandé et dépendances

### 10.1 Ordre d'exécution en jalons

```mermaid
graph LR
  P0[Phase 0 - Coeur transactionnel complet]
  P1[Phase 1 - Auth email/password et sessions]
  P1B[Phase 1b - Google OAuth]
  P2[Phase 2 - Organisateurs, rôles, audit]
  P3[Phase 3 - Catalogue, tarifs, promos, annulation event]
  P4[Phase 4 - Check-in, participants, PDF]
  P5A[Phase 5a - Payouts demande et validation admin]
  P5B[Phase 5b - Transfert automatique Bictorys - optionnel]
  P6[Phase 6 - SMTP prod, S3, OpenAPI, rétention, durcissement]

  P0 --> P1
  P1 --> P2
  P1 --> P1B
  P2 --> P3
  P2 --> P4
  P0 --> P4
  P2 --> P5A
  P3 --> P5A
  P5A --> P5B
  P3 --> P6
  P4 --> P6
```

| Jalon | Contenu | Valeur métier livrée | Peut démarrer après |
| --- | --- | --- | --- |
| **M1 (Phase 0 livrée)** | Phase 0 | Achat fiable (promos limitées sans survente, commandes gratuites, ventes datées, commissions figées), remboursements partiels/totaux cohérents (`Payment`, `Refund`, `RefundTicket`, `Order`, `Ticket`, stock) via `PaymentsService.requestRefund` (sans route HTTP avant Phase 2), emails d'expiration/annulation/remboursement, route PDF par commande. | **Livré** — les 6 gates passent au vert. |
| **M2 (Phase 1 livrée)** | Phase 1 (email/password + sessions) + 1b Google OAuth | Comptes clients et agents, sessions opaques révocables (`AuthSession`, vérification DB à chaque requête), rattachement `Order.userId`, double accès commandes session / token invité, consultation « mes commandes », conservation totale du mode invité, connexion Google (state/nonce/PKCE + code d’échange court). | **Livré** — les 6 gates passent au vert (M2 + 1b). |
| **M3** | Phase 2 + Phase 3 | Création d'organisateur, validation plateforme, gestion d'équipe par invitation sécurisée, back-office complet (événements, tarifs, codes promo), publication et annulation d'événement avec remboursement automatisé, exposition HTTP des remboursements protégés. | M2. |
| **M4** | Phase 4 | Accueil du public à l'événement : scan QR multi-agents sans double entrée possible, historique, stats, gestion des noms de participants et export CSV sécurisé. | M3 (ou M2 pour le code du scan, testé plus simplement sur données seed — recommandé après M3 pour des tests e2e naturels). |
| **M5** | Phase 5a (5b ensuite si Bictorys le permet) | Suivi du chiffre d'affaires net, demandes de reversement Wave/OM sans double paiement possible, validation finance et notifications. | M3 (et M4 pour un lot complet). |
| **M6** | Phase 6 (points transverses traités en continu au fil de l'eau) | Envoi SMTP réel, stockage S3 partagé multi-instances, Swagger complet, verrous de crons, rétention DB, durcissement proxy/CORS/logs. | M3+ en parallèle partiel, finalisation avant mise en production publique. |

### 10.2 Rappels de sécurité applicables à chaque phase

- Ne jamais exposer de route mutante sensible sans guard explicite : toute nouvelle route doit être soit `@Public()` avec sa propre preuve d'accès cryptographique (token de commande HMAC/SHA-256, signature de webhook HMAC + re-vérification API, token QR), soit authentifiée par session **et** autorisée par rôle/membership vérifié côté serveur.
- Protection IDOR systématique : toute ressource référencée par ID dans l'URL ou le body doit être rattachée au parent autorisé (`organizerId` de l'URL == `event.organizerId`, `order.id` == `ticket.orderItem.orderId`, `eventId` de l'URL == `ticket.eventId` au scan). Ajouter un test HTTP de type « utilisateur/org B tente d'accéder à la ressource de A → 403 ou 404 » pour **chaque** nouveau contrôleur.
- Aucun secret ni token en clair en base (`User.passwordHash` scrypt, `AuthSession.tokenHash` et `AuthToken.tokenHash` en SHA-256/HMAC, `OrganizerInvitation.tokenHash` en SHA-256, `Ticket.qrTokenHash` et `Order.accessTokenHash` déjà en SHA-256) et aucun token en clair dans `OutboxEvent.payload`, `AuditLog` (`before`/`after` sanitizés) ou les logs HTTP.
- Migrations toujours via `prisma migrate deploy` avec `migration.sql` complété pour les index partiels/CHECK (jamais `prisma db push`).

---

## 11. Décisions produit à trancher avant implémentation

Les décisions **1 à 4** (celles relevant de Phase 0 / M1) ont été tranchées selon les options recommandées et implémentées :

1. **Commission et frais — tranché** : commission plateforme (`Organizer.commissionRateBps`, clampée à `[0, 10000]`) prélevée sur le montant encaissé et à déduire des reversements organisateur (`Payout`, Phase 5), figée dans `Order.commissionAmount = floor((subtotalAmount - discountAmount) * bps / 10000)` au moment de la commande. `Order.feeAmount` (frais de service acheteur) reste à `0` (`totalAmount` inchangé).
2. **Réservation des quotas de codes promo — tranché** : quota réservé dès la création de la commande `PENDING_PAYMENT` (`reserveRedemption` atomique) et libéré uniquement sur transition effective `PENDING_PAYMENT → EXPIRED` ou `PENDING_PAYMENT → CANCELLED` (`count === 1` du `updateMany` gardé). Jamais libéré sur une commande `PAID` ; `GREATEST(0, redemptionsCount - 1)` protège le compteur.
3. **Remboursements — tranché côté moteur métier (rôles HTTP en Phase 2)** : billets `ACTIVE` remboursables ; billets `CHECKED_IN` refusés sauf option explicite `allowCheckedIn: true` (réservée au futur admin plateforme). Stock remis en vente automatiquement sauf si `Event.status === CANCELLED`, `Event.endsAt <= now` ou `restock: false`. En Phase 0, seule la méthode `PaymentsService.requestRefund` existe ; le contrôle `OWNER`/`ADMIN` organisateur et admin plateforme sera appliqué par les guards de la route HTTP en Phase 2.
4. **Visibilité `PRIVATE` des événements — tranché V1** : refusés sur le checkout public (`409 EVENT_NOT_PUBLIC`), non achetables en V1 (pas de liens privés signés pour l'instant).
5. **Reversements (`Payout`)** (à trancher pour Phase 5) :
   - *Recommandé* : V1 = demande de payout sur des commandes entières non encore reversées (solde complet ou sélection explicite `orderIds`) par `OWNER`, exécution manuelle/validée par l'admin plateforme avec référence Wave/OM saisie et contrôle d'unicité (`mark-succeeded`) ; automatisation API Bictorys (5b) seulement après confirmation des droits de transfert du compte Bictorys.
6. **Authentification Google OAuth (Phase 1b)** — **tranché et livré** : email/mot de passe + sessions opaques (M2) puis Google OAuth (1b) livrés. Google utilise `AuthProvider.GOOGLE` + `AuthAccount` (liaison par `sub`, liaison email uniquement si `email_verified=true`), `state`/`nonce`/PKCE + code d’échange court one-time (60 s), et réutilise la même `AuthSession` opaque/révocable.
