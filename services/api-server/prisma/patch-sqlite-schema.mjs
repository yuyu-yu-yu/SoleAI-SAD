import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

try {
  await ensureQuerySessionUserId();
  await ensureProductImageEmbeddingMetadata();
  await ensureQueryImagePreprocessSnapshot();
  await ensureIndexes();
} finally {
  await prisma.$disconnect();
}

async function ensureQuerySessionUserId() {
  if (!(await tableExists('QuerySession'))) return;
  const columns = await prisma.$queryRawUnsafe('PRAGMA table_info("QuerySession")');
  const hasUserId = Array.isArray(columns) && columns.some((column) => column.name === 'userId');
  if (!hasUserId) {
    await prisma.$executeRawUnsafe('ALTER TABLE "QuerySession" ADD COLUMN "userId" TEXT');
  }
}

async function ensureIndexes() {
  const statements = [
    'CREATE UNIQUE INDEX IF NOT EXISTS "User_email_key" ON "User"("email")',
    'CREATE UNIQUE INDEX IF NOT EXISTS "UserCredential_userId_key" ON "UserCredential"("userId")',
    'CREATE INDEX IF NOT EXISTS "QuerySession_userId_idx" ON "QuerySession"("userId")',
    'CREATE INDEX IF NOT EXISTS "UserProfileBlock_userId_blockType_idx" ON "UserProfileBlock"("userId", "blockType")',
    'CREATE INDEX IF NOT EXISTS "UserProfileBlock_userId_scope_status_idx" ON "UserProfileBlock"("userId", "scope", "status")',
    'CREATE INDEX IF NOT EXISTS "UserProfileIndex_userId_key_value_idx" ON "UserProfileIndex"("userId", "key", "value")',
    'CREATE INDEX IF NOT EXISTS "UserProfileIndex_blockId_idx" ON "UserProfileIndex"("blockId")',
    'CREATE INDEX IF NOT EXISTS "UserMemoryProposal_userId_status_idx" ON "UserMemoryProposal"("userId", "status")',
    'CREATE INDEX IF NOT EXISTS "UserMemoryProposal_sessionId_idx" ON "UserMemoryProposal"("sessionId")',
    'CREATE INDEX IF NOT EXISTS "UserMemoryAuditLog_userId_createdAt_idx" ON "UserMemoryAuditLog"("userId", "createdAt")',
    'CREATE INDEX IF NOT EXISTS "UserMemoryAuditLog_blockId_idx" ON "UserMemoryAuditLog"("blockId")',
    'CREATE INDEX IF NOT EXISTS "UserMemoryAuditLog_proposalId_idx" ON "UserMemoryAuditLog"("proposalId")',
    'CREATE INDEX IF NOT EXISTS "ProductImageEmbedding_productId_styleId_idx" ON "ProductImageEmbedding"("productId", "styleId")',
    'CREATE INDEX IF NOT EXISTS "QueryImagePreprocessSnapshot_sessionId_createdAt_idx" ON "QueryImagePreprocessSnapshot"("sessionId", "createdAt")',
    'CREATE INDEX IF NOT EXISTS "QueryImagePreprocessSnapshot_assetId_idx" ON "QueryImagePreprocessSnapshot"("assetId")',
  ];
  for (const statement of statements) {
    await prisma.$executeRawUnsafe(statement);
  }
}

async function ensureQueryImagePreprocessSnapshot() {
  if (await tableExists('QueryImagePreprocessSnapshot')) return;
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "QueryImagePreprocessSnapshot" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "sessionId" TEXT NOT NULL,
      "assetId" TEXT NOT NULL,
      "selectedBoxJson" TEXT NOT NULL DEFAULT '{}',
      "detectedBoxesJson" TEXT NOT NULL DEFAULT '[]',
      "selectionSource" TEXT NOT NULL,
      "status" TEXT NOT NULL,
      "imageWidth" INTEGER,
      "imageHeight" INTEGER,
      "embeddingProvider" TEXT,
      "embeddingModel" TEXT,
      "embeddingDimension" INTEGER,
      "embeddingVectorHash" TEXT,
      "cropImageRefJson" TEXT NOT NULL DEFAULT '{}',
      "rawJson" TEXT NOT NULL DEFAULT '{}',
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT "QueryImagePreprocessSnapshot_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "QuerySession" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
      CONSTRAINT "QueryImagePreprocessSnapshot_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "ImageAsset" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
    )
  `);
}

async function ensureProductImageEmbeddingMetadata() {
  if (!(await tableExists('ProductImageEmbedding'))) return;
  const columns = await prisma.$queryRawUnsafe('PRAGMA table_info("ProductImageEmbedding")');
  const names = Array.isArray(columns) ? new Set(columns.map((column) => column.name)) : new Set();
  const statements = [
    ['styleId', 'ALTER TABLE "ProductImageEmbedding" ADD COLUMN "styleId" TEXT'],
    ['imageRole', 'ALTER TABLE "ProductImageEmbedding" ADD COLUMN "imageRole" TEXT NOT NULL DEFAULT \'main\''],
    ['sourceImageUrl', 'ALTER TABLE "ProductImageEmbedding" ADD COLUMN "sourceImageUrl" TEXT'],
    ['imageBucketGroup', 'ALTER TABLE "ProductImageEmbedding" ADD COLUMN "imageBucketGroup" TEXT'],
    ['imageObjectKey', 'ALTER TABLE "ProductImageEmbedding" ADD COLUMN "imageObjectKey" TEXT'],
    ['qualityScore', 'ALTER TABLE "ProductImageEmbedding" ADD COLUMN "qualityScore" REAL'],
    ['preprocessJson', 'ALTER TABLE "ProductImageEmbedding" ADD COLUMN "preprocessJson" TEXT NOT NULL DEFAULT \'{}\''],
  ];

  for (const [name, statement] of statements) {
    if (!names.has(name)) {
      await prisma.$executeRawUnsafe(statement);
    }
  }
}

async function tableExists(tableName) {
  const rows = await prisma.$queryRawUnsafe(
    'SELECT name FROM sqlite_master WHERE type = ? AND name = ?',
    'table',
    tableName,
  );
  return Array.isArray(rows) && rows.length > 0;
}
