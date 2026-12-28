# EventFlow API

API de billetterie au Sénégal (NestJS 12, PostgreSQL 17, Prisma 7.10.1, Redis 7) avec paiement Mobile Money (Wave / Orange Money via Bictorys), réservation atomique de stock, webhooks idempotents, émission de billets PDF + QR et envoi de notifications asynchrone via **Transactional Outbox**.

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

```bash
npm test                  # tests unitaires (*.spec.ts)
npm run test:e2e          # tests e2e socle
npm run test:integration  # tests d'intégration et de concurrence sur PostgreSQL (base eventflow_test)
npm run lint              # oxlint type-aware
npm run build             # vérification TypeScript de production
```

Les tests d'intégration créent/migrent automatiquement la base `eventflow_test` (jamais `eventflow_db`) et exécutent de vraies transactions PostgreSQL concurrentes (survente, webhooks concurrents, expirations, paiements tardifs, bout en bout HTTP).

## Documentation

- [docs/architecture.md](docs/architecture.md) : graphe Mermaid des modules corrigé, frontières, machine à états, stratégie de sécurité Bictorys et Outbox.
- [AGENTS.md](AGENTS.md) : conventions NestJS du projet.
