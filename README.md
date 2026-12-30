# EventFlow API

API de billetterie au Sénégal (NestJS 12, PostgreSQL 17, Prisma 7.10.1, Redis 7) avec paiement Mobile Money (Wave / Orange Money / Free Money via Bictorys), réservation atomique de stock et de quotas promo, webhooks idempotents vérifiés serveur-à-serveur, remboursements partiels/totaux cohérents (moteur métier), émission de billets PDF + QR et envoi de notifications email asynchrones via **Transactional Outbox**.

## Fonctionnalités livrées (Phase 0 — M1, cœur transactionnel)

- **Gardes de vente à la création de commande** (toutes en `409` métier) : événement `PUBLISHED` d'un organisateur `ACTIVE` et `PUBLIC` (`EVENT_NOT_PUBLIC` si privé), événement non terminé (`EVENT_ALREADY_ENDED`), tarif `ACTIVE` ou `SOLD_OUT` (`TICKET_TYPE_UNAVAILABLE` si `INACTIVE`), fenêtres de vente `salesStartAt`/`salesEndAt` (`TICKET_SALES_NOT_STARTED` / `TICKET_SALES_ENDED`), bornes `minPerOrder`/`maxPerOrder` agrégées par tarif.
- **Stock et `SOLD_OUT`** : réservation SQL conditionnelle atomique triée par `ticketTypeId` (aucune survente, `INSUFFICIENT_STOCK` en cas d'épuisement même sur un tarif déjà marqué `SOLD_OUT`), synchronisation automatique `TicketType.status` `ACTIVE ↔ SOLD_OUT` sans jamais modifier un tarif `INACTIVE`.
- **Codes promo atomiques** (`PERCENTAGE` 1–100 et `FIXED_AMOUNT`) : quota réservé à la création (`PROMO_CODE_UNAVAILABLE` si épuisé/expiré/inactif) et libéré uniquement sur transition effective `PENDING_PAYMENT → EXPIRED | CANCELLED`, jamais sur une commande `PAID`.
- **Commandes à 0 XOF** (promo 100 % ou billets gratuits) : confirmées directement `PAID` avec un `Payment` `SUCCEEDED` `amount = 0` (`method` conservée, clé `zero:<orderId>`), **sans appel au PSP**, billets émis et quota promo consommé. Même en concurrence (replays de la même `Idempotency-Key`), toutes les réponses `201` contiennent les billets émis.
- **Commission organisateur figée** : `commissionAmount = floor((subtotal - discount) * commissionRateBps / 10000)` stockée sur `Order` et exposée par l'API (`feeAmount = 0`, `totalAmount` inchangé — la commission sera déduite des reversements en Phase 5).
- **Remboursements — moteur métier `PaymentsService.requestRefund` (aucune route HTTP avant la Phase 2)** : allocation proportionnelle exacte au XOF indépendante du lot (`RefundTicket` + index unique partiel anti-double remboursement par billet), gardes ordonnées sous verrou (`PAYMENT_NOT_REFUNDABLE`, `REFUND_AMOUNT_EXHAUSTED`, `TICKET_NOT_REFUNDABLE`), idempotence concurrente avec coalescence de l'appel PSP, non-rétrogradation `Payment`/`Order` (`PARTIALLY_REFUNDED`/`REFUNDED`), remise en vente du stock avant fin d'événement (sauf `restock: false` ou événement annulé), synchronisation des remboursements manuels Bictorys et réconciliation planifiée. Côté Bictorys réel, `PUT /transactions/{id}/refund` (`202` asynchrone, sans clé d'idempotence PSP) n'est confirmé `SUCCEEDED` qu'après preuve API/webhook.
- **4 emails en français via l'Outbox** (chaque type émis a son handler, 0 `FAILED`) : `tickets.issued` (seul avec pièces jointes PDF), `order.cancelled`, `order.expired`, `refund.succeeded`. En développement, `DevMailerService` écrit le HTML brut (`.html`) et le message MIME complet (`.eml` avec `To:` en clair et PJ PDF base64).
- **PDF de billets sécurisés** (billets `ACTIVE` ou `CHECKED_IN` uniquement ; `REFUNDED`/`CANCELLED` refusés en `409 TICKET_NOT_VALID`) :
  - `GET /api/v1/orders/:reference/tickets/:publicCode/pdf` avec header `x-order-access-token` (billet d'une autre commande → `404 TICKET_NOT_FOUND`, aucun `qrToken` dans l'URL — **route recommandée**) ;
  - `GET /api/v1/tickets/:publicCode/pdf?token=<qrToken>` (route historique conservée, `token` jamais loggué car la query string est exclue des logs et du `path` d'erreur).
  - Les deux renvoient `Cache-Control: private, no-store`. À l'émission, le QR PNG est aussi sauvegardé (`storage/tickets/<publicCode>.qr.png`).

## Fonctionnalités livrées (Phase 1 — M2, authentification)

- **Comptes email / mot de passe** avec mots de passe scrypt (`PasswordHasher` first-party, `logN: 17` en prod) et anti-énumération sur `register` / `forgot-password` (`202` générique constant, vérification dummy hash).
- **Sessions opaques révocables** (`AuthSession`, `randomBytes(32)` en base uniquement sous `sha256`, vérification en base à chaque requête via `OpaqueSessionProvider` + `@nestjs/authentication` / `@nestjs/authorization`) : aucune JWT de session, révocation immédiate (suspension, `logout`, `reset-password`, `change-password` sur les autres sessions), rotation sérialisée du refresh (concurrence sûre), cookie HttpOnly `eventflow_session` ou `Authorization: Bearer <token>`.
- **CSRF sur mutations par cookie** (`Origin` dans `CORS_ORIGINS` ou `Sec-Fetch-Site: same-origin|none`, sinon `403 CSRF_FORBIDDEN`) ; Bearer exempt.
- **Emails de secrets en direct** post-commit via `MailerPort` (hors Outbox, aucun secret en clair dans `OutboxEvent.payload`, `AuditLog` ou les logs) : `<APP_PUBLIC_URL>/verify-email?token=...` et `/reset-password?token=...`, écrits en `.html` + `.eml` en développement.
- **Endpoints** (sous `/api/v1`) : `POST /auth/register`, `POST /auth/verify-email`, `POST /auth/login`, `POST /auth/refresh`, `POST /auth/logout`, `GET /auth/me`, `PATCH /auth/me`, `POST /auth/change-password`, `POST /auth/forgot-password`, `POST /auth/reset-password`, `GET /me/orders` (paginé).
- **Double accès commandes** : rattachement `Order.userId` depuis la session (jamais du body) + accès par `x-order-access-token` **ou** par session (`userId` ou email vérifié correspondant au `buyerEmail`) sur `GET /orders/:reference`, `POST /orders/:reference/payments`, `POST /orders/:reference/cancel` et `GET /orders/:reference/tickets/:publicCode/pdf`. Le parcours invité reste 100 % intact.
- **Google OAuth (sous-lot 1b livré)** : `GET /auth/google` (state + nonce + PKCE, cookie court HttpOnly), `GET /auth/google/callback` (échange code serveur-à-serveur, liaison `AuthAccount` par `sub` Google, liaison email uniquement si `email_verified=true`), `POST /auth/google/exchange` (code d’échange à usage unique, 60 s, renvoie la session opaque + pose le cookie). Même session opaque/révocable que le login email/mot de passe.
- **Variables d'environnement ajoutées** : `AUTH_SESSION_TTL_DAYS` (défaut `7`), `AUTH_SESSION_TTL_HOURS` (optionnel, prioritaire), `AUTH_TOKEN_SECRET` (optionnel, ≥ 32 caractères, HMAC sur `AuthToken.tokenHash`), `APP_PUBLIC_URL` (optionnel, défaut `APP_URL`), `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_OAUTH_REDIRECT_URI` (optionnels, à définir ensemble). Voir `.env.example`.

## Prérequis

- Node.js **24** (ou ≥ 22.12)
- PostgreSQL **17** local (service Windows) ou distant
- Docker Desktop (pour Redis 7 uniquement)

## Installation rapide

```bash
# 1. Installer les dépendances (déclenche aussi prisma generate)
npm install

# 2. Configurer l'environnement
# Copier .env.example vers .env et renseigner DATABASE_URL + un BICTORY_WEBHOOK_SECRET fort (>= 32 caractères).
# Ne JAMAIS commiter .env.
cp .env.example .env

# 3. Démarrer Redis 7
docker compose up -d redis

# 4. Appliquer les migrations et injecter un jeu de données de démo
npm run prisma:deploy
npm run prisma:seed
```

Le script `prisma:seed` est idempotent (upsert) et affiche en JSON l'`organizerId`, l'`eventId` (événement publié), le `standardTicketTypeId` (10 000 XOF, stock 100) et le `vipTicketTypeId` (25 000 XOF, stock 10). Prérequis : créer la base PostgreSQL cible (`eventflow_db` en local) avant `prisma:deploy`.

## Lancer l'application

```bash
npm run start:dev     # mode watch (Nest CLI / ts-node avec métadonnées)
npm run build         # compilation CJS -> dist/main.js
npm start:prod        # lance node dist/main.js
```

- API sous le préfixe `http://localhost:3000/api/v1`
- Santé : `GET /health` (liveness) et `GET /ready` (PostgreSQL + Redis)
- Swagger (hors production) : `http://localhost:3000/docs`

## Tester le vertical slice en local sans compte Bictorys

Par défaut, `.env` utilise `PAYMENT_DRIVER=fake` (interdit en `NODE_ENV=production`).

1. Créer une commande :
   ```bash
   curl -X POST http://localhost:3000/api/v1/orders \
     -H "Content-Type: application/json" \
     -H "Idempotency-Key: test-123" \
     -d '{"eventId":"<EVENT_ID>","items":[{"ticketTypeId":"<TICKET_TYPE_ID>","quantity":2}],"buyerName":"Awa Ndiaye","buyerEmail":"awa@example.sn","method":"WAVE"}'
   ```
   La réponse contient `reference`, `accessToken` (à conserver : seul son hash SHA-256 est stocké en base) et `payments[0]` (`id`, `checkoutUrl`, `providerTransactionId`).
2. Simuler la confirmation Mobile Money (passe par le vrai traitement de webhook Bictorys avec secret + vérification API auprès de la gateway) :
   ```bash
   curl -X POST http://localhost:3000/api/v1/dev/payments/<PAYMENT_ID>/simulate \
     -H "Content-Type: application/json" \
     -d '{"outcome":"succeeded"}'
   ```
   (`<PAYMENT_ID>` est `payments[0].id` retourné à l'étape 1 ; le corps `{}` convient aussi, l'issue par défaut étant `succeeded`.)
3. Interroger la commande (token obligatoire) :
   ```bash
   curl http://localhost:3000/api/v1/orders/<REFERENCE> \
     -H "x-order-access-token: <ACCESS_TOKEN>"
   ```
   En mode `fake`, `/simulate` vide l'Outbox de façon synchrone avant de répondre : la commande est `PAID`, les billets apparaissent dans `tickets` (`publicCode`, `ticketName`, `status`), les PDF sont déjà écrits dans `./storage/tickets/<publicCode>.pdf` et les emails de développement (MIME `.eml` avec PJ PDF base64 + `.html`) dans `./storage/emails/`.

Pour tester le **vrai sandbox Bictorys**, passer `PAYMENT_DRIVER=bictorys`, renseigner `BICTORY_API_KEY`, `BICTORY_BASE_URL=https://api.test.bictorys.com/pay/v1` et `BICTORY_WEBHOOK_SECRET`, puis exposer `POST /api/v1/webhooks/bictorys` via une URL publique HTTPS (tunnel).

## Tests et qualité

**Prérequis d'exécution** : PostgreSQL 17 local actif **et Redis 7 démarré** (`docker compose up -d redis`, avec Docker Desktop lancé).
- `npm run test:e2e` démarre l'application complète et vérifie notamment `GET /ready`, qui interroge à la fois PostgreSQL (`SELECT 1`) et Redis (`PING`) : **sans Redis sur `localhost:6379`, `/ready` renvoie `503` et le test e2e échoue** (comportement voulu).
- `npm run test:integration` utilise PostgreSQL uniquement (pas besoin de Redis car `THROTTLE_ENABLED=false` en test), mais exige PostgreSQL actif.

```bash
npm test -- --runInBand    # tests unitaires (*.spec.ts) — sans base ni Redis
npm run test:integration   # intégration + concurrence réelle sur PostgreSQL (base eventflow_test)
npm run test:e2e           # e2e HTTP du socle — exige PostgreSQL + Redis actifs
npm run lint               # oxlint type-aware
npm run build              # build NestJS de production
npx tsc --noEmit -p tsconfig.json
```

Les tests d'intégration et e2e créent/migrent et réinitialisent automatiquement la base **`eventflow_test`** uniquement (`resetDatabase` refuse toute autre base — **`eventflow_db` n'est jamais touchée**). Ils exécutent de vraies transactions PostgreSQL concurrentes : survente stock/promo, webhooks concurrents et rejoués, expirations/annulations, paiements tardifs hors stock, commandes gratuites à 0 XOF en parallèle, remboursements partiels/totaux et idempotence concurrente de `requestRefund`, PDF/emails/erreurs SQL Prisma 7 et bout en bout HTTP.

## Documentation

- [docs/architecture.md](docs/architecture.md) : graphe Mermaid des modules, frontières, machine à états, gardes de vente/promo/stock, remboursements, PDF, sécurité Bictorys, Outbox et mapping des erreurs SQL Prisma 7.
- [docs/plan-implementation.md](docs/plan-implementation.md) : feuille de route des phases (Phase 0 / M1 livré, Phase 1 / M2 livré, 1b Google OAuth livré ; Phases 2 à 6 à venir, dont exposition HTTP des remboursements en Phase 2).
- [AGENTS.md](AGENTS.md) : conventions NestJS du projet.
