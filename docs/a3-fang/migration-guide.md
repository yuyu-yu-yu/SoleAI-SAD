# A3 Consistency & Cache Versioning Migration Guide

This guide documents the SQLite schema additions introduced for Assignment 3 (catalogue versioning, session optimistic concurrency, idempotent operation receipts, row-versioned rollback protection, and local offer quote observations).

## Schema Changes (`prisma/schema.prisma` & `000002_a3_fang_consistency`)

1. **`CatalogState`**: singleton row (`id = 'default'`, `revision INT DEFAULT 1`) incremented inside the same SQL transaction as every visible catalogue write (product import commit, manual update, delete, batch delete, batch rollback, embedding rebuild).
2. **`QuerySession`**: adds `revision INT NOT NULL DEFAULT 0`, `activeCropId TEXT`, and `activeCandidateSnapshotId TEXT` as atomic view pointers.
3. **`SessionTurn`**: replaces non-unique `SessionTurn_sessionId_turnIndex_idx` with unique `SessionTurn_sessionId_turnIndex_key(sessionId, turnIndex)`. `CandidateSnapshot(sessionId, turnIndex)` intentionally remains non-unique because a single turn can have multiple snapshots (e.g., initial fast-ANN + refined snapshot).
4. **`SessionOperationReceipt`**: stores `(sessionId, operationId)` unique receipts with input fingerprint, `turnId`, `turnIndex`, `committedRevision`, `cropId`, `candidateSnapshotId`, and serialized replay payload (`ON DELETE CASCADE` with `QuerySession`).
5. **`Product.rowVersion` & `ProductImportChange.afterRowVersion`**: detects manual edits or later batches on the same `importBatchId` so stale batch rollbacks cannot overwrite newer manual price edits.
6. **`OfferObservation`**: stores seller/SKU/currency/delivery-scoped quote observations with `(source, eventId)` deduplication for freshness and delivered-price eligibility checks.

## Initializing a Fresh Database

```bash
DATABASE_URL="file:./dev.db" npm --workspace services/api-server run db:init
```

`db:init` executes `000001_init/migration.sql` followed by `prisma/patch-sqlite-schema.mjs`, which idempotently applies all A3 tables, columns, backfills, and unique indexes.

## Upgrading an Existing SQLite Database

1. Back up the SQLite file first:
   ```bash
   cp dev.db dev.db.bak
   ```
2. Run the idempotent patcher (safe to execute repeatedly):
   ```bash
   DATABASE_URL="file:./dev.db" node services/api-server/prisma/patch-sqlite-schema.mjs
   ```
3. **Duplicate `SessionTurn` pre-check (non-destructive safety guard)**:
   Before creating `SessionTurn_sessionId_turnIndex_key`, `patch-sqlite-schema.mjs` scans for duplicate `(sessionId, turnIndex)` rows:
   ```sql
   SELECT "sessionId", "turnIndex", COUNT(*) AS "count"
   FROM "SessionTurn"
   GROUP BY "sessionId", "turnIndex"
   HAVING COUNT(*) > 1;
   ```
   If any duplicates are present from pre-fix concurrent writes, the script prints the conflicting `(sessionId, turnIndex, count)` pairs and exits with `MIGRATION_ABORTED_DUPLICATE_SESSION_TURNS` **without deleting or mutating any rows**. Operators must inspect and resolve conflicting rows manually before re-running the upgrade.

## Safe Rollback Procedure

1. Stop the API server before rolling back the database file.
2. Restore the pre-migration SQLite snapshot (`mv dev.db.bak dev.db`).
3. If reverting only the new objects on a live database without restoring the full backup, drop the additive tables/indexes (`SessionOperationReceipt`, `OfferObservation`, `CatalogState`, `SessionTurn_sessionId_turnIndex_key`) and recreate `CREATE INDEX IF NOT EXISTS "SessionTurn_sessionId_turnIndex_idx" ON "SessionTurn"("sessionId", "turnIndex")`. Note that SQLite versions prior to 3.35 do not support `ALTER TABLE DROP COLUMN`; keeping the pre-upgrade `.bak` file is the recommended rollback path.
