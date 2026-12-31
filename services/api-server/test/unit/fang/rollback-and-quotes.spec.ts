import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import configuration from '../../../src/common/config/configuration';
import { PersistenceModule } from '../../../src/persistence/prisma/persistence.module';
import { PrismaService } from '../../../src/persistence/prisma/prisma.service';
import { ProductPoolModule } from '../../../src/modules/product-pool/product-pool.module';
import { ProductPoolService } from '../../../src/modules/product-pool/application/product-pool.service';
import { CatalogRevisionService } from '../../../src/modules/product-pool/application/catalog-revision.service';
import {
  HANDOFF_QUOTE_WINDOW_MS,
  LocalSellerOfferAdapter,
  OfferQuoteService,
  OfferScopeKey,
  PROMO_QUOTE_WINDOW_MS,
  REGULAR_QUOTE_WINDOW_MS,
} from '../../../src/modules/product-pool/application/offer-quote.service';
import { EMBEDDING_PROVIDER } from '../../../src/modules/product-pool/application/embedding.constants';
import { CandidatesModule } from '../../../src/modules/candidates/candidates.module';
import { CandidatesService } from '../../../src/modules/candidates/application/candidates.service';

const API_DIR = path.resolve(__dirname, '../../..');

function createTempSqliteDb(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `soleai-fang-${name}-`));
  const dbPath = path.join(dir, 'test.db');
  execFileSync('sqlite3', [dbPath], {
    input: fs.readFileSync(
      path.join(API_DIR, 'prisma/migrations/000001_init/migration.sql'),
      'utf8',
    ),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  execFileSync('node', [path.join(API_DIR, 'prisma/patch-sqlite-schema.mjs')], {
    cwd: API_DIR,
    env: { ...process.env, DATABASE_URL: `file:${dbPath}` },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return dbPath;
}

describe('Fang rollback rowVersion guard, price-only embedding reuse, and quote freshness boundaries', () => {
  let dbPath: string;
  let mod: TestingModule;
  let prisma: PrismaService;
  let pool: ProductPoolService;
  let catalogRevision: CatalogRevisionService;
  let quotes: OfferQuoteService;
  let candidates: CandidatesService;
  const embedMock = {
    embedImage: jest.fn(),
    embedText: jest.fn(),
    embedMultimodal: jest.fn(),
  };

  beforeEach(async () => {
    dbPath = createTempSqliteDb('rollback-quotes');
    process.env.DATABASE_URL = `file:${dbPath}`;
    process.env.A3_CACHE_MODE = 'm1';
    embedMock.embedImage.mockClear();
    embedMock.embedText.mockClear();
    embedMock.embedMultimodal.mockClear();

    mod = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [configuration] }),
        PersistenceModule,
        ProductPoolModule,
        CandidatesModule,
      ],
    })
      .overrideProvider(EMBEDDING_PROVIDER)
      .useValue(embedMock)
      .compile();

    prisma = mod.get(PrismaService);
    pool = mod.get(ProductPoolService);
    catalogRevision = mod.get(CatalogRevisionService);
    quotes = mod.get(OfferQuoteService);
    candidates = mod.get(CandidatesService);
  });

  afterEach(async () => {
    await mod.close();
    fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
  });

  async function seedBatchProduct(input: {
    batchId: string;
    productId: string;
    beforePrice: string;
    afterPrice: string;
    afterRowVersion: number | null;
    currentRowVersion: number;
  }) {
    await prisma.productImportBatch.upsert({
      where: { id: input.batchId },
      update: {},
      create: {
        id: input.batchId,
        batchSource: input.batchId,
        status: 'completed',
        totalCount: 1,
        succeededCount: 1,
      },
    });
    await prisma.product.create({
      data: {
        id: input.productId,
        importBatchId: input.batchId,
        platform: 'taobao',
        title: `Shoe ${input.productId}`,
        priceAmount: input.afterPrice,
        currency: 'CNY',
        stockStatus: 'in_stock',
        shopName: 'Taobao Shop',
        shopType: 'official',
        productUrl: `https://example.invalid/${input.productId}`,
        imagePublicUrl: `https://example.invalid/img/${input.productId}.jpg`,
        tagStatus: 'verified',
        brand: 'Nike',
        category: 'shoe',
        keywordsJson: '["nike","shoe"]',
        normalizedTagsJson: '{}',
        rawPayloadJson: '{}',
        tagConfidence: 0.95,
        rowVersion: input.currentRowVersion,
      },
    });
    await prisma.productImageEmbedding.create({
      data: {
        id: `emb_${input.productId}`,
        productId: input.productId,
        imageRole: 'main',
        embeddingKind: 'multimodal',
        provider: 'test_stub',
        modelName: 'test-v1',
        dimension: 4,
        vectorJson: JSON.stringify([0.8, 0.2, 0.1, 0.0]),
        vectorHash: 'vh_orig',
        qualityScore: 0.95,
      },
    });
    await prisma.productImportChange.create({
      data: {
        id: `chg_${input.productId}_${input.batchId}`,
        batchId: input.batchId,
        productId: input.productId,
        action: 'updated',
        afterRowVersion: input.afterRowVersion,
        beforeJson: JSON.stringify({
          product: {
            importBatchId: null,
            externalId: null,
            platform: 'taobao',
            title: `Shoe ${input.productId}`,
            priceAmount: input.beforePrice,
            currency: 'CNY',
            stockStatus: 'in_stock',
            shopName: 'Taobao Shop',
            shopType: 'official',
            productUrl: `https://example.invalid/${input.productId}`,
            sourceImageUrl: null,
            imageBucketGroup: null,
            imageObjectKey: null,
            imagePublicUrl: `https://example.invalid/img/${input.productId}.jpg`,
            tagStatus: 'verified',
            brand: 'Nike',
            category: 'shoe',
            modelLine: null,
            colorFamily: null,
            colorway: null,
            shoeType: null,
            keywordsJson: '["nike","shoe"]',
            normalizedTagsJson: '{}',
            rawPayloadJson: '{}',
            tagConfidence: 0.95,
            createdAt: '2026-10-01T00:00:00.000Z',
            updatedAt: '2026-10-01T00:00:00.000Z',
          },
          embeddings: [
            {
              id: `emb_before_${input.productId}`,
              productId: input.productId,
              styleId: null,
              imageRole: 'main',
              embeddingKind: 'multimodal',
              sourceImageUrl: null,
              imageBucketGroup: null,
              imageObjectKey: null,
              provider: 'test_stub',
              modelName: 'test-v1',
              dimension: 4,
              vectorJson: JSON.stringify([0.8, 0.2, 0.1, 0.0]),
              vectorHash: 'vh_before',
              qualityScore: 0.95,
              preprocessJson: '{}',
              createdAt: '2026-10-01T00:00:00.000Z',
            },
          ],
        }),
        afterJson: '{}',
      },
    });
  }

  it('blocks stale rollback after same-batch manual price edit (160 -> 150) and preserves 150', async () => {
    await seedBatchProduct({
      batchId: 'batch_manual_guard',
      productId: 'prod_M',
      beforePrice: '199',
      afterPrice: '160',
      afterRowVersion: 2,
      currentRowVersion: 2,
    });

    const revBefore = await catalogRevision.getRevision();
    // Manual price edit to 150 keeps importBatchId = batch_manual_guard, increments rowVersion -> 3 and g -> g+1
    await pool.updateProduct('prod_M', { priceAmount: '150' });
    const revAfterEdit = await catalogRevision.getRevision();
    expect(revAfterEdit).toBe(revBefore + 1);

    // Price-only edit must NOT recompute embeddings
    const embs = await prisma.productImageEmbedding.findMany({
      where: { productId: 'prod_M' },
    });
    expect(embs).toHaveLength(1);
    expect(embs[0].id).toBe('emb_prod_M');
    expect(embedMock.embedImage).not.toHaveBeenCalled();
    expect(embedMock.embedMultimodal).not.toHaveBeenCalled();

    // Dry run reports PRODUCT_MODIFIED_AFTER_IMPORT
    const dryRun = await pool.rollbackImportBatch('batch_manual_guard', {
      dryRun: true,
    });
    expect(dryRun.conflictCount).toBe(1);
    expect(dryRun.conflicts[0].reason).toBe('PRODUCT_MODIFIED_AFTER_IMPORT');

    // Actual rollback is rejected and preserves 150
    await expect(
      pool.rollbackImportBatch('batch_manual_guard'),
    ).rejects.toThrow();
    const current = await prisma.product.findUnique({ where: { id: 'prod_M' } });
    expect(current?.priceAmount).toBe('150');
    expect(current?.rowVersion).toBe(3);
  });

  it('safely rejects rollback when legacy afterRowVersion is null (unprovable history)', async () => {
    await seedBatchProduct({
      batchId: 'batch_legacy_null',
      productId: 'prod_L',
      beforePrice: '199',
      afterPrice: '160',
      afterRowVersion: null,
      currentRowVersion: 1,
    });
    const dryRun = await pool.rollbackImportBatch('batch_legacy_null', {
      dryRun: true,
    });
    expect(dryRun.conflictCount).toBe(1);
    expect(dryRun.conflicts[0].reason).toBe('PRODUCT_ROW_VERSION_UNPROVABLE');
    await expect(pool.rollbackImportBatch('batch_legacy_null')).rejects.toThrow();
  });

  it('performs atomic rollback on clean batch, increments catalog revision, and rolls back cleanly on tx interruption', async () => {
    await seedBatchProduct({
      batchId: 'batch_clean',
      productId: 'prod_C1',
      beforePrice: '199',
      afterPrice: '160',
      afterRowVersion: 2,
      currentRowVersion: 2,
    });
    await seedBatchProduct({
      batchId: 'batch_clean',
      productId: 'prod_C2',
      beforePrice: '220',
      afterPrice: '175',
      afterRowVersion: 2,
      currentRowVersion: 2,
    });

    const revStart = await catalogRevision.getRevision();

    // Inject interruption mid-rollback -> entire tx rolls back, both prices unchanged
    await expect(
      pool.rollbackImportBatch('batch_clean', { faultAfterFirstChange: true }),
    ).rejects.toThrow('INJECTED_ROLLBACK_INTERRUPTION');
    expect((await prisma.product.findUnique({ where: { id: 'prod_C1' } }))?.priceAmount).toBe('160');
    expect((await prisma.product.findUnique({ where: { id: 'prod_C2' } }))?.priceAmount).toBe('175');
    expect(await catalogRevision.getRevision()).toBe(revStart);

    // Real rollback succeeds, restores both prices, increments g monotonically
    const res = await pool.rollbackImportBatch('batch_clean');
    expect('restoredProductCount' in res ? res.restoredProductCount : -1).toBe(2);
    expect((await prisma.product.findUnique({ where: { id: 'prod_C1' } }))?.priceAmount).toBe('199');
    expect((await prisma.product.findUnique({ where: { id: 'prod_C2' } }))?.priceAmount).toBe('220');
    expect(await catalogRevision.getRevision()).toBe(revStart + 1);
  });

  it('enforces p.6 quote deduplication, late-lower-price non-revival, equal-timestamp conflict, exact expiry boundaries, and 2s handoff cap', async () => {
    const t0 = Date.parse('2026-12-29T10:00:00.000Z');
    const keyA: OfferScopeKey = {
      productId: 'prod_P',
      sellerId: 'seller_tao',
      skuId: 'sku_42_white',
      currency: 'CNY',
      deliveryContext: 'CN-SH-standard',
    };

    // 1. Ingest & deduplicate by (source, eventId)
    const first = await quotes.ingestObservation({
      ...keyA,
      source: 'feed_a',
      eventId: 'evt_1',
      productPriceFen: 18900,
      shippingFen: 1000,
      mandatoryFeesFen: 0,
      discountFen: 500,
      stockStatus: 'in_stock',
      observedPriceAt: new Date(t0),
      observedStockAt: new Date(t0),
      collectedAt: new Date(t0),
    });
    const dup = await quotes.ingestObservation({
      ...keyA,
      source: 'feed_a',
      eventId: 'evt_1',
      productPriceFen: 18900,
      shippingFen: 1000,
      stockStatus: 'in_stock',
      observedPriceAt: new Date(t0),
      observedStockAt: new Date(t0),
    });
    expect(first.deduplicated).toBe(false);
    expect(dup.deduplicated).toBe(true);

    // 2. Exact regular expiry boundary: 15 min (900,000 ms)
    const justBeforeExpiry = await quotes.evaluateOffer(keyA, {
      context: 'browse',
      nowMs: t0 + REGULAR_QUOTE_WINDOW_MS - 1,
    });
    expect(justBeforeExpiry.eligibleForComparison).toBe(true);
    expect(justBeforeExpiry.deliveredTotalFen).toBe(19400); // 18900 + 1000 - 500

    const exactBoundary = await quotes.evaluateOffer(keyA, {
      context: 'browse',
      nowMs: t0 + REGULAR_QUOTE_WINDOW_MS,
    });
    expect(exactBoundary.expired).toBe(true);
    expect(exactBoundary.eligibleForComparison).toBe(false);
    expect(exactBoundary.displayMode).toBe('dated_reference');

    // 3. Hand-off boundary: 60 s exact expiry
    const handoffValid = await quotes.evaluateOffer(keyA, {
      context: 'handoff',
      nowMs: t0 + HANDOFF_QUOTE_WINDOW_MS - 1,
    });
    expect(handoffValid.eligibleForComparison).toBe(true);
    const handoffExact = await quotes.evaluateOffer(keyA, {
      context: 'handoff',
      nowMs: t0 + HANDOFF_QUOTE_WINDOW_MS,
    });
    expect(handoffExact.expired).toBe(true);
    expect(handoffExact.eligibleForComparison).toBe(false);

    // 4. Promo expiry uses earliest of (min(priceAt, stockAt) + 2 min, promoEndsAt, sellerDeadlineAt)
    const keyPromo: OfferScopeKey = { ...keyA, sellerId: 'seller_promo' };
    await quotes.ingestObservation({
      ...keyPromo,
      source: 'feed_p',
      eventId: 'evt_p1',
      productPriceFen: 17900,
      shippingFen: 0,
      stockStatus: 'in_stock',
      isPromo: true,
      observedPriceAt: new Date(t0 + 10_000),
      observedStockAt: new Date(t0), // earlier observed time anchors window!
      promoEndsAt: new Date(t0 + 90_000), // earlier than t0 + 120_000!
    });
    expect((await quotes.evaluateOffer(keyPromo, { nowMs: t0 + 89_999 })).eligibleForComparison).toBe(true);
    expect((await quotes.evaluateOffer(keyPromo, { nowMs: t0 + 90_000 })).expired).toBe(true);
    expect(PROMO_QUOTE_WINDOW_MS).toBe(120_000);

    // 5. Late older lower price enters history but CANNOT revive newer out_of_stock
    const keyOos: OfferScopeKey = { ...keyA, sellerId: 'seller_oos' };
    await quotes.ingestObservation({
      ...keyOos,
      source: 'feed_s',
      eventId: 'evt_oos_newer',
      productPriceFen: 18500,
      shippingFen: 0,
      stockStatus: 'out_of_stock',
      observedPriceAt: new Date(t0 + 20_000),
      observedStockAt: new Date(t0 + 20_000),
      collectedAt: new Date(t0 + 20_000),
    });
    await quotes.ingestObservation({
      ...keyOos,
      source: 'feed_s',
      eventId: 'evt_late_cheaper_older',
      productPriceFen: 15000,
      shippingFen: 0,
      stockStatus: 'in_stock',
      observedPriceAt: new Date(t0 + 5_000),
      observedStockAt: new Date(t0 + 5_000),
      collectedAt: new Date(t0 + 30_000), // collected later, observed earlier!
    });
    const oosEval = await quotes.evaluateOffer(keyOos, { nowMs: t0 + 35_000 });
    expect(oosEval.historyCount).toBe(2);
    expect(oosEval.stockStatus).toBe('out_of_stock');
    expect(oosEval.eligibleForComparison).toBe(false);
    expect(oosEval.displayMode).toBe('dated_reference');

    // 6. Equal-timestamp conflicting observations require recheck
    const keyConflict: OfferScopeKey = { ...keyA, sellerId: 'seller_conflict' };
    await quotes.ingestObservation({
      ...keyConflict,
      source: 'feed_c1',
      eventId: 'evt_c1',
      productPriceFen: 18000,
      shippingFen: 0,
      stockStatus: 'in_stock',
      observedPriceAt: new Date(t0 + 10_000),
      observedStockAt: new Date(t0 + 10_000),
    });
    await quotes.ingestObservation({
      ...keyConflict,
      source: 'feed_c2',
      eventId: 'evt_c2',
      productPriceFen: 19500,
      shippingFen: 0,
      stockStatus: 'in_stock',
      observedPriceAt: new Date(t0 + 10_000),
      observedStockAt: new Date(t0 + 10_000),
    });
    const conflictEval = await quotes.evaluateOffer(keyConflict, { nowMs: t0 + 15_000 });
    expect(conflictEval.recheckRequired).toBe(true);
    expect(conflictEval.eligibleForComparison).toBe(false);
    expect(conflictEval.ineligibleReasons).toContain('EQUAL_TIMESTAMP_PRICE_CONFLICT');

    // 7. Missing shipping -> dated_reference, excluded from lowest-price comparison decision
    const keyNoShip: OfferScopeKey = { ...keyA, sellerId: 'seller_noship' };
    await quotes.ingestObservation({
      ...keyNoShip,
      source: 'feed_n',
      eventId: 'evt_n1',
      productPriceFen: 12000,
      shippingFen: null,
      stockStatus: 'in_stock',
      observedPriceAt: new Date(t0 + 10_000),
      observedStockAt: new Date(t0 + 10_000),
    });
    const comparison = await candidates.evaluateOfferComparison(
      [keyA, keyOos, keyConflict, keyNoShip],
      { context: 'browse', nowMs: t0 + 35_000 },
    );
    expect(comparison?.lowestEligibleOffer?.key.sellerId).toBe('seller_tao');
    expect(comparison?.eligibleOffers).toHaveLength(1);
    expect(comparison?.datedReferenceOffers).toHaveLength(3);

    // 8. Handoff recheck caps slow seller at <= 2s and falls back to dated reference
    const slowSeller: LocalSellerOfferAdapter = {
      fetchLatestOffer: async () =>
        new Promise((resolve) => {
          const timer = setTimeout(() => resolve(null), 5000);
          timer.unref?.();
        }),
    };
    const started = Date.now();
    const timedOutEval = await quotes.evaluateHandoffWithRecheck(keyA, slowSeller, {
      nowMs: t0 + HANDOFF_QUOTE_WINDOW_MS + 1000,
      timeoutMs: 200,
    });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(1500);
    expect(timedOutEval.recheckTimedOut).toBe(true);
    expect(timedOutEval.displayMode).toBe('dated_reference');
    expect(timedOutEval.eligibleForComparison).toBe(false);

    // Fast seller refresh succeeds within cap
    const fastSeller: LocalSellerOfferAdapter = {
      fetchLatestOffer: async (k) => ({
        ...k,
        source: 'seller_live_recheck',
        eventId: 'evt_live_1',
        productPriceFen: 18800,
        shippingFen: 800,
        stockStatus: 'in_stock',
        observedPriceAt: new Date(t0 + HANDOFF_QUOTE_WINDOW_MS + 1000),
        observedStockAt: new Date(t0 + HANDOFF_QUOTE_WINDOW_MS + 1000),
      }),
    };
    const refreshed = await quotes.evaluateHandoffWithRecheck(keyA, fastSeller, {
      nowMs: t0 + HANDOFF_QUOTE_WINDOW_MS + 1000,
      timeoutMs: 2000,
    });
    expect(refreshed.eligibleForComparison).toBe(true);
    expect(refreshed.deliveredTotalFen).toBe(19600);
  });
});
