-- A3 Fang consistency & caching schema migration (SQLite)
-- Pre-condition: verify there are no duplicate (sessionId, turnIndex) rows in SessionTurn
-- before creating SessionTurn_sessionId_turnIndex_key. Use prisma/patch-sqlite-schema.mjs
-- for idempotent upgrades with built-in duplicate-turn conflict detection.

-- 1. Catalogue revision state (singleton row id = 'default')
CREATE TABLE IF NOT EXISTS "CatalogState" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT OR IGNORE INTO "CatalogState" ("id", "revision", "updatedAt")
VALUES ('default', 1, CURRENT_TIMESTAMP);

-- 2. Optimistic view state on QuerySession
ALTER TABLE "QuerySession" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "QuerySession" ADD COLUMN "activeCropId" TEXT;
ALTER TABLE "QuerySession" ADD COLUMN "activeCandidateSnapshotId" TEXT;

-- 3. Row version protection for product edits & import rollbacks
ALTER TABLE "Product" ADD COLUMN "rowVersion" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "ProductImportChange" ADD COLUMN "afterRowVersion" INTEGER;

-- 4. Durable per-session operation receipts for idempotent retries
CREATE TABLE IF NOT EXISTS "SessionOperationReceipt" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sessionId" TEXT NOT NULL,
    "operationId" TEXT NOT NULL,
    "operationType" TEXT NOT NULL DEFAULT 'turn',
    "fingerprint" TEXT NOT NULL,
    "turnId" TEXT,
    "turnIndex" INTEGER,
    "committedRevision" INTEGER NOT NULL,
    "cropId" TEXT,
    "candidateSnapshotId" TEXT,
    "responseJson" TEXT NOT NULL DEFAULT '{}',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SessionOperationReceipt_sessionId_fkey"
        FOREIGN KEY ("sessionId") REFERENCES "QuerySession" ("id")
        ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "SessionOperationReceipt_sessionId_operationId_key"
    ON "SessionOperationReceipt"("sessionId", "operationId");
CREATE INDEX IF NOT EXISTS "SessionOperationReceipt_sessionId_createdAt_idx"
    ON "SessionOperationReceipt"("sessionId", "createdAt");

-- 5. Local quote observations for freshness / delivered-price eligibility checks (p. 6)
CREATE TABLE IF NOT EXISTS "OfferObservation" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "productId" TEXT NOT NULL,
    "sellerId" TEXT NOT NULL,
    "skuId" TEXT NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'CNY',
    "deliveryContext" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "productPriceFen" INTEGER NOT NULL,
    "shippingFen" INTEGER,
    "mandatoryFeesFen" INTEGER NOT NULL DEFAULT 0,
    "discountFen" INTEGER NOT NULL DEFAULT 0,
    "stockStatus" TEXT NOT NULL,
    "variantMatched" BOOLEAN NOT NULL DEFAULT true,
    "conditionMatched" BOOLEAN NOT NULL DEFAULT true,
    "isPromo" BOOLEAN NOT NULL DEFAULT false,
    "observedPriceAt" DATETIME NOT NULL,
    "observedStockAt" DATETIME NOT NULL,
    "promoEndsAt" DATETIME,
    "sellerDeadlineAt" DATETIME,
    "collectedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS "OfferObservation_source_eventId_key"
    ON "OfferObservation"("source", "eventId");
CREATE INDEX IF NOT EXISTS "OfferObservation_productId_sellerId_skuId_currency_deliveryContext_idx"
    ON "OfferObservation"("productId", "sellerId", "skuId", "currency", "deliveryContext");
CREATE INDEX IF NOT EXISTS "OfferObservation_observedPriceAt_idx"
    ON "OfferObservation"("observedPriceAt");
CREATE INDEX IF NOT EXISTS "OfferObservation_observedStockAt_idx"
    ON "OfferObservation"("observedStockAt");

-- 6. Enforce unique turn index per session (CandidateSnapshot remains non-unique per turn)
DROP INDEX IF EXISTS "SessionTurn_sessionId_turnIndex_idx";
CREATE UNIQUE INDEX IF NOT EXISTS "SessionTurn_sessionId_turnIndex_key"
    ON "SessionTurn"("sessionId", "turnIndex");
