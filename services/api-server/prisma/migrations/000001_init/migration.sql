CREATE TABLE IF NOT EXISTS "ImageAsset" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "assetGroupId" TEXT NOT NULL,
    "variantType" TEXT NOT NULL,
    "isPrimaryRecognitionAsset" BOOLEAN NOT NULL DEFAULT false,
    "sourceType" TEXT,
    "bucketGroup" TEXT NOT NULL,
    "objectKey" TEXT NOT NULL,
    "uploadStatus" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "QuerySession" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "assetId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "stage" TEXT NOT NULL,
    "entrySource" TEXT NOT NULL,
    "categoryHint" TEXT,
    "currentTurnIndex" INTEGER NOT NULL DEFAULT 0,
    "degraded" BOOLEAN NOT NULL DEFAULT false,
    "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastActiveAt" DATETIME NOT NULL,
    CONSTRAINT "QuerySession_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "ImageAsset" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "ProductProfileSnapshot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sessionId" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "brand" TEXT,
    "size" TEXT,
    "color" TEXT,
    "keywordsJson" TEXT NOT NULL DEFAULT '[]',
    "styleTagsJson" TEXT NOT NULL DEFAULT '[]',
    "sceneTagsJson" TEXT NOT NULL DEFAULT '[]',
    "confidence" REAL,
    "rawJson" TEXT NOT NULL DEFAULT '{}',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProductProfileSnapshot_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "QuerySession" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "SessionTurn" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sessionId" TEXT NOT NULL,
    "turnIndex" INTEGER NOT NULL,
    "message" TEXT NOT NULL,
    "parsedFilterJson" TEXT NOT NULL DEFAULT '{}',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SessionTurn_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "QuerySession" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "FilterSnapshot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sessionId" TEXT NOT NULL,
    "turnIndex" INTEGER NOT NULL,
    "priceMin" TEXT,
    "priceMax" TEXT,
    "timeConstraintDays" INTEGER,
    "urgentDeliveryPreferred" BOOLEAN NOT NULL DEFAULT false,
    "stockOnly" BOOLEAN NOT NULL DEFAULT false,
    "shopType" TEXT,
    "color" TEXT,
    "brand" TEXT,
    "platform" TEXT,
    "sortRule" TEXT NOT NULL DEFAULT 'price_asc',
    "rawJson" TEXT NOT NULL DEFAULT '{}',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FilterSnapshot_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "QuerySession" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "CandidateSnapshot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sessionId" TEXT NOT NULL,
    "turnIndex" INTEGER NOT NULL,
    "degraded" BOOLEAN NOT NULL DEFAULT false,
    "appliedFilterJson" TEXT NOT NULL DEFAULT '{}',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CandidateSnapshot_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "QuerySession" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "CandidateItem" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "snapshotId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "platformName" TEXT NOT NULL,
    "amount" TEXT NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'CNY',
    "shopName" TEXT,
    "shopType" TEXT,
    "stockStatus" TEXT NOT NULL,
    "coverImageUrl" TEXT,
    "productUrl" TEXT,
    "matchSummaryJson" TEXT NOT NULL DEFAULT '{}',
    "normalizedAttributesJson" TEXT NOT NULL DEFAULT '{}',
    "rawPayloadJson" TEXT NOT NULL DEFAULT '{}',
    "recommendationReasonJson" TEXT NOT NULL DEFAULT '[]',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CandidateItem_snapshotId_fkey" FOREIGN KEY ("snapshotId") REFERENCES "CandidateSnapshot" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS "ExternalSnapshot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "provider" TEXT NOT NULL,
    "requestJson" TEXT NOT NULL DEFAULT '{}',
    "responseJson" TEXT NOT NULL DEFAULT '{}',
    "status" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "FallbackSnapshot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "sessionId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "payloadJson" TEXT NOT NULL DEFAULT '{}',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FallbackSnapshot_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "QuerySession" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "ProductProfileSnapshot_sessionId_key" ON "ProductProfileSnapshot"("sessionId");
CREATE INDEX IF NOT EXISTS "SessionTurn_sessionId_turnIndex_idx" ON "SessionTurn"("sessionId", "turnIndex");
CREATE INDEX IF NOT EXISTS "FilterSnapshot_sessionId_turnIndex_idx" ON "FilterSnapshot"("sessionId", "turnIndex");
CREATE INDEX IF NOT EXISTS "CandidateSnapshot_sessionId_turnIndex_idx" ON "CandidateSnapshot"("sessionId", "turnIndex");
CREATE INDEX IF NOT EXISTS "CandidateItem_snapshotId_idx" ON "CandidateItem"("snapshotId");
