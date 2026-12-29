import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { Product } from '@prisma/client';
import { InMemoryCacheStore } from '../../../src/cache/implementations/in-memory-cache.store';
import { AnnSearchService } from '../../../src/modules/product-pool/application/ann-search.service';
import { LocalProductSearchProviderService } from '../../../src/modules/product-pool/application/local-product-search-provider.service';
import { StandardProductSearchResultAdapterService } from '../../../src/modules/product-pool/application/standard-product-search-result-adapter.service';
import { StandardProductSearchSignalsAdapterService } from '../../../src/modules/product-pool/application/standard-product-search-signals-adapter.service';
import { validateAnnotationCsv, validateC1Dataset } from '../../../scripts/a3-zang/c1-dataset-loader';
import { runC1Experiment } from '../../../scripts/a3-zang/c1-retrieval-harness';

function makeProduct(overrides: Partial<Product> & { id: string }): Product {
  return {
    importBatchId: null,
    rowVersion: 1,
    externalId: overrides.id,
    platform: 'tmall',
    title: overrides.title ?? `Test Shoe ${overrides.id}`,
    priceAmount: '399.00',
    currency: 'CNY',
    stockStatus: 'in_stock',
    shopName: 'Official Store',
    shopType: 'flagship',
    productUrl: `https://example.invalid/${overrides.id}`,
    sourceImageUrl: null,
    imageBucketGroup: null,
    imageObjectKey: null,
    imagePublicUrl: `https://example.invalid/${overrides.id}.jpg`,
    tagStatus: 'verified',
    brand: 'Nike',
    category: 'shoe',
    modelLine: 'Air Force 1',
    colorFamily: 'white',
    colorway: 'white',
    shoeType: 'skate',
    keywordsJson: '["Nike","white","shoe"]',
    normalizedTagsJson: '{}',
    rawPayloadJson: JSON.stringify({ fulfillment: { freeShipping: true } }),
    tagConfidence: 1,
    createdAt: new Date('2026-06-24T00:00:00.000Z'),
    updatedAt: new Date('2026-06-24T00:00:00.000Z'),
    ...overrides,
  };
}

describe('C1 retrieval evaluation & real scoring invariants', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('proves admission score (0.45V+0.30T+0.15I+0.10B) order differs from match sort score (0.55V+0.35T+0.10I)', async () => {
    jest.useFakeTimers();
    // Candidate A: high businessScore (1.0, cheaper in-stock flagship) & higher visual verification I (0.85), lower V (0.60)
    //   scoreFinal(A)     = 0.45*0.60 + 0.30*0.50 + 0.15*0.85 + 0.10*1.00 = 0.6475
    //   matchSortScore(A) = 0.55*0.60 + 0.35*0.50 + 0.10*0.85             = 0.5900
    // Candidate B: low businessScore (0.30, expensive non-flagship unknown stock) & lower I (0.55), higher V (0.76)
    //   scoreFinal(B)     = 0.45*0.76 + 0.30*0.50 + 0.15*0.55 + 0.10*0.30 = 0.6045  (< 0.6475!)
    //   matchSortScore(B) = 0.55*0.76 + 0.35*0.50 + 0.10*0.55             = 0.6480  (> 0.5900!)
    const prodA = makeProduct({
      id: 'prod_high_admission',
      priceAmount: '199.00',
      stockStatus: 'in_stock',
      shopType: 'flagship',
      title: 'Nike Air Force 1 White Skate Shoe A',
    });
    const prodB = makeProduct({
      id: 'prod_high_match_sort',
      priceAmount: '899.00',
      stockStatus: 'unknown',
      shopType: 'normal',
      shopName: 'Small Shop',
      title: 'Nike Air Force 1 White Skate Shoe B',
    });

    const config = new ConfigService({
      ann: { provider: 'sqlite_vec_js_scan', minScore: 0.5, topK: 10 },
      embedding: { provider: 'test_vec', dimension: 4, annEmbeddingKind: 'visual' },
      search: {
        globalCandidateLimit: 10,
        prefetchLimit: 20,
        visualVerifyMaxCandidates: 2,
        visualVerifyConcurrency: 2,
        visualVerifyTimeoutMs: 5000,
        visualVerifyMinConfidence: 0.5,
        resultMinScore: 0.55,
      },
    });

    const service = new LocalProductSearchProviderService(
      { product: { findMany: jest.fn().mockResolvedValue([prodA, prodB]) } } as never,
      {
        search: jest.fn().mockResolvedValue([
          {
            productId: prodA.id,
            styleId: null,
            imageRole: 'main',
            rawScore: 0.6,
            score: 0.6,
            passedMinScore: true,
            embeddingId: 'e_a',
            embeddingKind: 'visual',
            provider: 'sqlite_vec_js_scan',
            embeddingProvider: 'test_vec',
          },
          {
            productId: prodB.id,
            styleId: null,
            imageRole: 'main',
            rawScore: 0.76,
            score: 0.76,
            passedMinScore: true,
            embeddingId: 'e_b',
            embeddingKind: 'visual',
            provider: 'sqlite_vec_js_scan',
            embeddingProvider: 'test_vec',
          },
        ]),
      },
      { buildQueryEmbedding: async () => [1, 0, 0, 0] },
      new StandardProductSearchResultAdapterService(config),
      new StandardProductSearchSignalsAdapterService(),
      {
        verifyCandidate: jest.fn(async ({ candidate }: { candidate: { title: string } }) => ({
          sameProduct: true,
          sameColorway: true,
          confidence: candidate.title.endsWith('A') ? 0.85 : 0.55,
          verificationStatus: 'verified' as const,
          verificationSource: 'model' as const,
          raw: { source: 'controlled_verifier' },
        })),
      },
      {} as never,
      new InMemoryCacheStore(),
      config,
    );

    const results = await service.searchShoes({
      keywords: ['Nike', 'white'],
      profile: {
        category: 'shoe',
        brand: 'Nike',
        modelLine: null,
        colorFamily: 'white',
        colorway: null,
        shoeType: null,
        size: null,
        color: 'white',
        styleTags: [],
        sceneTags: [],
        keywords: ['Nike'],
        confidence: 0.9,
        raw: {},
      },
      queryEmbedding: [1, 0, 0, 0],
      embeddingKind: 'visual',
      filters: { sortRule: 'relevance_desc' },
      limit: 10,
    });

    expect(results).toHaveLength(2);
    const idOf = (r: (typeof results)[number]) => String(r.normalizedAttributes.productId);
    const byId = new Map(results.map((r) => [idOf(r), r]));
    const scoreA = (byId.get(prodA.id)?.matchSummary as Record<string, number>).finalScore;
    const scoreB = (byId.get(prodB.id)?.matchSummary as Record<string, number>).finalScore;

    // Admission finalScore puts A ahead of B...
    expect(scoreA).toBeGreaterThan(scoreB);
    // ...but relevance_desc matchSortScore ranks B ahead of A!
    expect(idOf(results[0])).toBe(prodB.id);
    expect(idOf(results[1])).toBe(prodA.id);
    jest.clearAllTimers();
  });

  it('deduplicates AnnSearchService results per productId:styleId keeping the highest cosine score across batches', async () => {
    const rows = [
      { id: 'e1', productId: 'p1', styleId: 's1', imageRole: 'side', embeddingKind: 'visual', provider: 'p', dimension: 4, vectorJson: JSON.stringify([0.6, 0.8, 0, 0]) },
      { id: 'e2', productId: 'p1', styleId: 's1', imageRole: 'main', embeddingKind: 'visual', provider: 'p', dimension: 4, vectorJson: JSON.stringify([0.98, 0.2, 0, 0]) },
      { id: 'e3', productId: 'p1', styleId: 's2', imageRole: 'main', embeddingKind: 'visual', provider: 'p', dimension: 4, vectorJson: JSON.stringify([0.8, 0.6, 0, 0]) },
    ];
    let calls = 0;
    const prisma = {
      productImageEmbedding: {
        findMany: jest.fn(async (args: { where: { id?: { gt?: string } }; take: number }) => {
          calls += 1;
          const gt = args.where.id?.gt;
          return rows.filter((r) => !gt || r.id > gt).slice(0, args.take);
        }),
      },
    };
    const ann = new AnnSearchService(
      prisma as never,
      new ConfigService({
        ann: { provider: 'sqlite_vec_js_scan', minScore: 0.68, topK: 10, scanBatchSize: 50 },
        embedding: { provider: 'p', dimension: 4, annEmbeddingKind: 'visual' },
      }),
    );

    const out = await ann.search({
      queryVector: [1, 0, 0, 0],
      productIds: ['p1'],
      topK: 10,
      embeddingKind: 'visual',
    });

    expect(calls).toBeGreaterThanOrEqual(2);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ productId: 'p1', styleId: 's1', embeddingId: 'e2' });
    expect(out[1]).toMatchObject({ productId: 'p1', styleId: 's2', embeddingId: 'e3' });
  });

  it('runs the full C1 synthetic retrieval matrix with zero hard-constraint violations and proper wrong-tag contrast', async () => {
    const output = await runC1Experiment();

    expect(output.records).toHaveLength(36); // 2 modes x 3 tag variants x 6 queries
    expect(output.formalDatasetStatus.status).toBe('blocked');
    expect(output.formalDatasetStatus.reasons.length).toBeGreaterThan(0);

    // Every single run must have 0 explicit user hard-constraint violations
    for (const r of output.records) {
      expect(r.hardConstraintViolations).toBe(0);
    }

    // Zero-positive query C1-Q3 must have recallAt10=null and zeroPositiveQuery=true
    const q3Runs = output.records.filter((r) => r.queryId === 'C1-Q3-zero-positive');
    expect(q3Runs).toHaveLength(6);
    for (const r of q3Runs) {
      expect(r.zeroPositiveQuery).toBe(true);
      expect(r.recallAt10).toBeNull();
    }

    // Explicit user brand Nike vs wrong model brand Adidas (Q4): fusion MUST keep Nike (recall > 0, 0 violations)
    const q4FusionWrong = output.records.find(
      (r) =>
        r.queryId === 'C1-Q4-explicit-brand-vs-wrong-prediction' &&
        r.mode === 'light_tag_ann_fusion' &&
        r.tagVariant === 'wrong',
    );
    expect(q4FusionWrong?.hardConstraintViolations).toBe(0);
    expect(q4FusionWrong?.recallAt10).toBe(1);

    // Without explicit brand (Q1), wrong model brand tag Adidas causes recall drop in fusion compared to correct tag
    const q1FusionCorrect = output.records.find(
      (r) =>
        r.queryId === 'C1-Q1-same-color-rival' &&
        r.mode === 'light_tag_ann_fusion' &&
        r.tagVariant === 'correct',
    );
    const q1FusionWrong = output.records.find(
      (r) =>
        r.queryId === 'C1-Q1-same-color-rival' &&
        r.mode === 'light_tag_ann_fusion' &&
        r.tagVariant === 'wrong',
    );
    expect(q1FusionCorrect?.recallAt10).toBe(1);
    expect(q1FusionWrong?.recallAt10).toBe(0);
    expect(q1FusionWrong?.missedRelevantReasons[0]?.reason).toContain('filtered_by_wrong_model_brand_tag');

    // Empty Turn 1 does not poison Turn 2 re-query (Q5)
    const q5FusionCorrect = output.records.find(
      (r) =>
        r.queryId === 'C1-Q5-requery-after-empty' &&
        r.mode === 'light_tag_ann_fusion' &&
        r.tagVariant === 'correct',
    );
    expect(q5FusionCorrect?.initialEmptyQueryResultCount).toBe(0);
    expect(q5FusionCorrect?.recallAt10).toBe(1);
  });

  it('validates the blank 30-photo formal annotation template as blocked until reconciled', () => {
    const csvPath = path.resolve(
      __dirname,
      '../../../../../docs/a3-zang/c1-annotation-template.csv',
    );
    const result = validateAnnotationCsv(csvPath);
    expect(result.rowCount).toBe(30);
    expect(result.bucketCounts).toEqual({
      visible_logo: 10,
      occluded_logo: 10,
      similar_rival: 10,
    });
    expect(result.readyForFormalImport).toBe(false);
    expect(result.blockReasons.length).toBeGreaterThan(0);

    // Also verifies invalid dataset detection
    const invalid = validateC1Dataset({
      datasetId: '',
      datasetKind: 'formal_labelled_photos',
      seed: 'bad',
      embedding: { provider: 'p', model: 'm', version: '1', dimension: 4, kind: 'visual' },
      thresholds: { k: 10, annMinScore: 0.68, resultMinScore: 0.55, scanBatchSize: 50 },
      products: [],
      queries: [],
    });
    expect(invalid.valid).toBe(false);
    expect(invalid.formalReady).toBe(false);
  });
});
