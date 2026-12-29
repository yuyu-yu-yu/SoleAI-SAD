import * as fs from 'fs';
import * as path from 'path';
import { performance } from 'perf_hooks';
import { ConfigService } from '@nestjs/config';
import { Product } from '@prisma/client';
import { ProductProfileResult } from '../../src/adapters/model/model-adapter.interface';
import { CandidateSeed } from '../../src/adapters/search-provider/search-provider.interface';
import { InMemoryCacheStore } from '../../src/cache/implementations/in-memory-cache.store';
import { AnnSearchService } from '../../src/modules/product-pool/application/ann-search.service';
import { AnnSearchInput, AnnSearchResult } from '../../src/modules/product-pool/application/ann-search-port.interface';
import { LocalProductSearchProviderService } from '../../src/modules/product-pool/application/local-product-search-provider.service';
import { StandardProductSearchResultAdapterService } from '../../src/modules/product-pool/application/standard-product-search-result-adapter.service';
import { StandardProductSearchSignalsAdapterService } from '../../src/modules/product-pool/application/standard-product-search-signals-adapter.service';
import {
  C1Dataset,
  C1ProductFixture,
  C1ProfileFixture,
  C1QueryFixture,
  loadC1Dataset,
  validateAnnotationCsv,
} from './c1-dataset-loader';

export type C1PipelineMode = 'current_ann_then_refine' | 'light_tag_ann_fusion';
export type C1TagVariant = 'correct' | 'missing' | 'wrong';

export interface C1QueryRunRecord {
  runId: string;
  queryId: string;
  scenario: string;
  mode: C1PipelineMode;
  stage: 'initial_first_screen' | 'refined_or_fusion';
  tagVariant: C1TagVariant;
  k: number;
  topKProductIds: string[];
  topKCandidateKeys: string[];
  relevantProductIds: string[];
  zeroPositiveQuery: boolean;
  hits: number;
  denominator: number;
  recallAt10: number | null;
  hardConstraintViolations: number;
  hardConstraintViolationDetails: string[];
  tagCandidateProductCount: number;
  annScopedProductCount: number;
  scannedEmbeddingCount: number;
  annBatchCount: number;
  dedupedProductStyleCount: number;
  fallbackToFullVisualScope: boolean;
  initialEmptyQueryResultCount?: number;
  includedReasons: Array<{ productId: string; rank: number; recallSources: unknown; displayScore: unknown }>;
  missedRelevantReasons: Array<{ productId: string; reason: string }>;
  durationMs: number;
  datasetId: string;
  datasetKind: C1Dataset['datasetKind'];
  seed: string;
  embeddingConfig: C1Dataset['embedding'];
}

export interface C1GroupSummary {
  mode: C1PipelineMode;
  tagVariant: C1TagVariant;
  evaluatedPositiveQueries: number;
  zeroPositiveQueries: number;
  macroRecallAt10: number;
  totalHardConstraintViolations: number;
  meanScannedEmbeddings: number;
  meanDurationMs: number;
}

export interface C1ExperimentOutput {
  datasetId: string;
  datasetKind: C1Dataset['datasetKind'];
  seed: string;
  embedding: C1Dataset['embedding'];
  thresholds: C1Dataset['thresholds'];
  productionComponents: string[];
  replacedDependencies: string[];
  records: C1QueryRunRecord[];
  groupSummaries: C1GroupSummary[];
  formalDatasetStatus: {
    status: 'blocked' | 'ready';
    reasons: string[];
    templateValidation?: ReturnType<typeof validateAnnotationCsv>;
  };
}

interface InMemoryEmbeddingRow {
  id: string;
  productId: string;
  styleId: string | null;
  imageRole: string;
  embeddingKind: string;
  provider: string;
  dimension: number;
  vectorJson: string;
}

function toPrismaProduct(fixture: C1ProductFixture): Product {
  return {
    id: fixture.id,
    importBatchId: null,
    externalId: fixture.externalId,
    platform: fixture.platform,
    title: fixture.title,
    priceAmount: fixture.priceAmount,
    currency: 'CNY',
    stockStatus: fixture.stockStatus,
    shopName: fixture.shopName,
    shopType: fixture.shopType,
    productUrl: `https://example.invalid/products/${fixture.id}`,
    sourceImageUrl: null,
    imageBucketGroup: null,
    imageObjectKey: null,
    imagePublicUrl: `https://example.invalid/images/${fixture.id}.jpg`,
    tagStatus: 'verified',
    brand: fixture.brand,
    category: fixture.category,
    modelLine: fixture.modelLine,
    colorFamily: fixture.colorFamily,
    colorway: fixture.colorway,
    shoeType: fixture.shoeType,
    keywordsJson: JSON.stringify([
      fixture.brand,
      fixture.modelLine,
      fixture.colorFamily,
      fixture.shoeType,
    ].filter(Boolean)),
    normalizedTagsJson: JSON.stringify({
      brand: fixture.brand,
      modelLine: fixture.modelLine,
      colorFamily: fixture.colorFamily,
      shoeType: fixture.shoeType,
    }),
    rawPayloadJson: JSON.stringify({
      fulfillment: { freeShipping: fixture.freeShipping === true },
      shop: { ratings: { overall: 4.8 } },
    }),
    tagConfidence: 1,
    createdAt: new Date('2026-06-24T00:00:00.000Z'),
    updatedAt: new Date('2026-06-24T00:00:00.000Z'),
  };
}

function toProductProfile(fixture: C1ProfileFixture): ProductProfileResult {
  return {
    category: fixture.category,
    brand: fixture.brand,
    modelLine: fixture.modelLine,
    colorFamily: fixture.colorFamily,
    colorway: fixture.colorway ?? null,
    shoeType: fixture.shoeType,
    size: null,
    color: fixture.colorFamily,
    styleTags: [],
    sceneTags: [],
    keywords: fixture.keywords,
    confidence: fixture.brand ? 0.92 : 0,
    raw: { source: 'c1_controlled_profile_fixture' },
  };
}

function buildInMemoryPrisma(dataset: C1Dataset) {
  const products = dataset.products.map(toPrismaProduct);
  const embeddings: InMemoryEmbeddingRow[] = [];
  for (const prod of dataset.products) {
    for (const emb of prod.embeddings) {
      embeddings.push({
        id: emb.id,
        productId: prod.id,
        styleId: emb.styleId,
        imageRole: emb.imageRole,
        embeddingKind: dataset.embedding.kind,
        provider: dataset.embedding.provider,
        dimension: dataset.embedding.dimension,
        vectorJson: JSON.stringify(emb.vector),
      });
    }
  }
  embeddings.sort((a, b) => a.id.localeCompare(b.id));

  let lastScannedEmbeddingCount = 0;
  let lastBatchCount = 0;

  const prisma = {
    resetCounters() {
      lastScannedEmbeddingCount = 0;
      lastBatchCount = 0;
    },
    getCounters() {
      return {
        scannedEmbeddingCount: lastScannedEmbeddingCount,
        batchCount: lastBatchCount,
      };
    },
    product: {
      findMany: async (args?: { where?: Record<string, unknown> }) => {
        const where = args?.where ?? {};
        return products.filter((p) => {
          if (where.tagStatus && p.tagStatus !== where.tagStatus) return false;
          if (where.category && p.category !== where.category) return false;
          if (where.stockStatus && p.stockStatus !== where.stockStatus) return false;
          if (where.shopType && p.shopType !== where.shopType) return false;
          const plat = where.platform as
            | string
            | { in?: string[]; notIn?: string[] }
            | undefined;
          if (typeof plat === 'string' && p.platform !== plat) return false;
          if (plat && typeof plat === 'object') {
            if (Array.isArray(plat.in) && !plat.in.includes(p.platform)) return false;
            if (Array.isArray(plat.notIn) && plat.notIn.includes(p.platform)) return false;
          }
          return true;
        });
      },
    },
    productImageEmbedding: {
      findMany: async (args: {
        where: {
          embeddingKind?: string;
          provider?: string;
          dimension?: number;
          productId?: { in?: string[] };
          id?: { gt?: string };
        };
        take?: number;
      }) => {
        const w = args.where ?? {};
        const idSet = w.productId?.in ? new Set(w.productId.in) : null;
        const matched = embeddings.filter((e) => {
          if (w.embeddingKind && e.embeddingKind !== w.embeddingKind) return false;
          if (w.provider && e.provider !== w.provider) return false;
          if (w.dimension && e.dimension !== w.dimension) return false;
          if (idSet && !idSet.has(e.productId)) return false;
          if (w.id?.gt && !(e.id > w.id.gt)) return false;
          return true;
        });
        const page = typeof args.take === 'number' ? matched.slice(0, args.take) : matched;
        if (page.length > 0) {
          lastScannedEmbeddingCount += page.length;
          lastBatchCount += 1;
        }
        return page;
      },
    },
    imageAsset: {
      findUnique: async () => null,
    },
  };

  return { prisma, products, embeddings };
}

/**
 * Mirrors SessionsService.withProfileSearchConstraints (read-only production rule)
 * so C1 evaluates the exact constraint interaction between explicit user filters
 * and model-inferred profile tags.
 */
function applySessionProfileSearchConstraints(
  filters: Record<string, unknown>,
  profile: ProductProfileResult,
): Record<string, unknown> {
  const explicitBrands = Array.isArray(filters.brandsInclude)
    ? filters.brandsInclude.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
  const excludedBrands = Array.isArray(filters.brandsExclude)
    ? filters.brandsExclude.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
  const profileBrand = typeof profile.brand === 'string' && profile.brand.trim().length > 0
    ? profile.brand.trim()
    : null;
  const brand =
    explicitBrands.length === 0 && excludedBrands.length === 0
      ? profileBrand
      : null;
  return {
    ...filters,
    ...(brand ? { brand, strictBrandScope: true, requireProfileTagMatch: true } : {}),
    profileSearchConstraints: {
      brand: brand ?? null,
      shoeType: profile.category === 'shoe' ? profile.shoeType ?? null : null,
      color: null,
      recognizedColorSignal: profile.colorFamily ?? profile.color ?? profile.colorway ?? null,
      source: 'product_profile',
    },
  };
}

function extractProductId(item: CandidateSeed): string | null {
  const attr = item.normalizedAttributes?.productId;
  if (typeof attr === 'string' && attr.length > 0) return attr;
  const source = (item.rawPayload?.productPoolSource as Record<string, unknown> | undefined)?.productId;
  return typeof source === 'string' && source.length > 0 ? source : null;
}

function extractPoolSource(item: CandidateSeed): Record<string, unknown> {
  return (item.rawPayload?.productPoolSource as Record<string, unknown> | undefined) ?? {};
}

function checkProductConstraintViolations(
  prod: C1ProductFixture,
  explicitFilters: Record<string, unknown>,
): string[] {
  const violations: string[] = [];
  const priceMax =
    explicitFilters.priceMax !== undefined && explicitFilters.priceMax !== null
      ? Number(explicitFilters.priceMax)
      : null;
  const priceMin =
    explicitFilters.priceMin !== undefined && explicitFilters.priceMin !== null
      ? Number(explicitFilters.priceMin)
      : null;
  const platformsExclude = new Set(
    Array.isArray(explicitFilters.platformsExclude)
      ? explicitFilters.platformsExclude.map((p) => String(p).toLowerCase())
      : [],
  );
  const platformsInclude = new Set(
    Array.isArray(explicitFilters.platformsInclude)
      ? explicitFilters.platformsInclude.map((p) => String(p).toLowerCase())
      : [],
  );
  const brandsInclude = Array.isArray(explicitFilters.brandsInclude)
    ? explicitFilters.brandsInclude.map((b) => String(b).toLowerCase())
    : [];
  const stockOnly = explicitFilters.stockOnly === true;

  const price = Number(prod.priceAmount);
  if (priceMax !== null && Number.isFinite(price) && price > priceMax) {
    violations.push(`${prod.id}: price ${price} > priceMax ${priceMax}`);
  }
  if (priceMin !== null && Number.isFinite(price) && price < priceMin) {
    violations.push(`${prod.id}: price ${price} < priceMin ${priceMin}`);
  }
  if (platformsExclude.has(prod.platform.toLowerCase())) {
    violations.push(`${prod.id}: platform ${prod.platform} is excluded`);
  }
  if (platformsInclude.size > 0 && !platformsInclude.has(prod.platform.toLowerCase())) {
    violations.push(`${prod.id}: platform ${prod.platform} not in platformsInclude`);
  }
  if (
    brandsInclude.length > 0 &&
    !brandsInclude.includes((prod.brand ?? '').toLowerCase())
  ) {
    violations.push(
      `${prod.id}: brand ${prod.brand ?? 'null'} violates explicit brandsInclude=${JSON.stringify(brandsInclude)}`,
    );
  }
  if (stockOnly && prod.stockStatus !== 'in_stock') {
    violations.push(`${prod.id}: stockStatus ${prod.stockStatus} violates stockOnly`);
  }
  return violations;
}

function checkHardConstraintViolations(
  results: CandidateSeed[],
  productsById: Map<string, C1ProductFixture>,
  explicitFilters: Record<string, unknown>,
): string[] {
  const violations: string[] = [];
  for (const item of results) {
    const prodId = extractProductId(item);
    const prod = prodId ? productsById.get(prodId) : undefined;
    if (!prod) continue;
    violations.push(...checkProductConstraintViolations(prod, explicitFilters));
  }
  return violations;
}

export async function runC1Experiment(options?: {
  datasetPath?: string;
  annotationCsvPath?: string;
}): Promise<C1ExperimentOutput> {
  const defaultDatasetPath = path.resolve(
    __dirname,
    '../../test/a3-zang/fixtures/c1-synthetic-dataset.json',
  );
  const datasetPath = options?.datasetPath ?? defaultDatasetPath;
  const { dataset, validation } = loadC1Dataset(datasetPath);
  if (!validation.valid) {
    throw new Error(`Invalid C1 dataset: ${validation.errors.join('; ')}`);
  }

  const { prisma } = buildInMemoryPrisma(dataset);
  const productsById = new Map(dataset.products.map((p) => [p.id, p]));

  const config = new ConfigService({
    ann: {
      provider: 'sqlite_vec_js_scan',
      topK: 50,
      minScore: dataset.thresholds.annMinScore,
      scanBatchSize: dataset.thresholds.scanBatchSize,
      slowQueryMs: 10000,
    },
    embedding: {
      provider: dataset.embedding.provider,
      dimension: dataset.embedding.dimension,
      annEmbeddingKind: dataset.embedding.kind,
    },
    search: {
      globalCandidateLimit: 30,
      initialReturnLimit: 30,
      prefetchLimit: 120,
      imageAnnRecallMultiplier: 4,
      imageAnnRecallMinCandidates: 360,
      imageAnnRecallMaxCandidates: 800,
      visualVerifyMaxCandidates: 0, // Isolate deterministic ANN+Tag scoring without remote vision LLM calls
      visualVerifyConcurrency: 10,
      visualVerifyTimeoutMs: 5000,
      visualVerifyMinConfidence: 0.5,
      resultMinScore: dataset.thresholds.resultMinScore,
      imageBackfillMinResultCount: 10,
      imageBackfillMinScore: 0.38,
      imageBackfillMinAnnScore: 0.48,
      imageBackfillMinTagScore: 0.24,
      imageBackfillCandidateMultiplier: 3,
    },
  });

  const realAnn = new AnnSearchService(prisma as never, config);
  const realSignals = new StandardProductSearchSignalsAdapterService();
  const realResultAdapter = new StandardProductSearchResultAdapterService(config);

  let lastAnnScopedIds: string[] = [];
  let lastAnnResults: AnnSearchResult[] = [];
  const instrumentedAnn = {
    search: async (input: AnnSearchInput): Promise<AnnSearchResult[]> => {
      lastAnnScopedIds = [...(input.productIds ?? [])];
      lastAnnResults = await realAnn.search(input);
      return lastAnnResults;
    },
  };

  const modes: C1PipelineMode[] = [
    'current_ann_then_refine',
    'light_tag_ann_fusion',
  ];
  const tagVariants: C1TagVariant[] = ['correct', 'missing', 'wrong'];
  const k = dataset.thresholds.k;
  const records: C1QueryRunRecord[] = [];
  let seq = 0;

  for (const mode of modes) {
    for (const tagVariant of tagVariants) {
      for (const query of dataset.queries) {
        seq += 1;
        const freshCache = new InMemoryCacheStore();
        const searchProvider = new LocalProductSearchProviderService(
          prisma as never,
          instrumentedAnn,
          { buildQueryEmbedding: async () => query.queryVector },
          realResultAdapter,
          realSignals,
          {
            verifyCandidate: async () => ({
              sameProduct: null,
              sameColorway: null,
              confidence: 0,
              verificationStatus: 'not_verified',
              verificationSource: 'ann_only',
              raw: {},
            }),
          },
          {} as never,
          freshCache,
          config,
        );

        const profile = toProductProfile(query.profiles[tagVariant]);
        const hasSignal = Boolean(
          profile.brand || profile.modelLine || profile.colorFamily || profile.shoeType,
        );

        let initialEmptyCount: number | undefined;
        if (query.initialEmptyFilters) {
          const emptyFirst = await searchProvider.searchShoes({
            keywords: profile.keywords,
            profile,
            queryEmbedding: query.queryVector,
            embeddingKind: dataset.embedding.kind,
            filters: {
              ...query.initialEmptyFilters,
              searchPipelineMode: mode,
            },
            limit: k,
          });
          initialEmptyCount = emptyFirst.length;
        }

        prisma.resetCounters();
        lastAnnScopedIds = [];
        lastAnnResults = [];

        const startedAt = performance.now();
        let results: CandidateSeed[];
        let stage: C1QueryRunRecord['stage'];

        if (mode === 'current_ann_then_refine') {
          // Image-first fast ANN screen (before profile tags arrive; explicit user filters still apply)
          stage = 'initial_first_screen';
          const pendingProfile: ProductProfileResult = {
            category: 'shoe',
            brand: null,
            modelLine: null,
            colorFamily: null,
            colorway: null,
            shoeType: null,
            size: null,
            color: null,
            styleTags: [],
            sceneTags: [],
            keywords: ['鞋'],
            confidence: 0,
            raw: { source: 'fast_image_session_placeholder' },
          };
          results = await searchProvider.searchFastAnnShoes({
            keywords: pendingProfile.keywords,
            profile: pendingProfile,
            queryEmbedding: query.queryVector,
            embeddingKind: dataset.embedding.kind,
            category: 'shoe',
            filters: {
              ...query.explicitFilters,
              searchPipelineMode: mode,
            },
            limit: k,
          });
        } else {
          // Light tag + ANN fusion: mirrors SessionsService.searchLightTagAnnFusionWithFallback
          stage = 'refined_or_fusion';
          if (!hasSignal) {
            results = await searchProvider.searchFastAnnShoes({
              keywords: profile.keywords,
              profile,
              queryEmbedding: query.queryVector,
              embeddingKind: dataset.embedding.kind,
              category: 'shoe',
              filters: {
                ...query.explicitFilters,
                searchPipelineMode: mode,
              },
              limit: k,
            });
          } else {
            const fusionFilters = applySessionProfileSearchConstraints(
              {
                ...query.explicitFilters,
                searchPipelineMode: mode,
              },
              profile,
            );
            results = await searchProvider.searchShoes({
              keywords: profile.keywords,
              profile,
              queryEmbedding: query.queryVector,
              embeddingKind: dataset.embedding.kind,
              filters: fusionFilters,
              limit: k,
            });
          }
        }

        const durationMs = Number((performance.now() - startedAt).toFixed(3));
        const counters = prisma.getCounters();

        const topK = results.slice(0, k);
        const topKProductIds = [
          ...new Set(
            topK
              .map((item) => extractProductId(item))
              .filter((id): id is string => Boolean(id)),
          ),
        ];
        const topKCandidateKeys = topK.map(
          (item) =>
            item.productPoolKey ??
            `${extractProductId(item) ?? 'unknown'}:${String(extractPoolSource(item).styleId ?? 'product')}`,
        );

        const relevantSet = new Set(query.relevantProductIds);
        const zeroPositiveQuery = relevantSet.size === 0;
        const hits = topKProductIds.filter((id) => relevantSet.has(id)).length;
        const denominator = relevantSet.size;
        const recallAt10 = zeroPositiveQuery
          ? null
          : Number((hits / denominator).toFixed(4));

        const violationDetails = checkHardConstraintViolations(
          topK,
          productsById,
          query.explicitFilters,
        );

        // Compute tag-recall candidate count using the provider's own filtered scope for explanation
        const fullEligiblePoolCount = dataset.products.filter(
          (prod) => checkProductConstraintViolations(prod, query.explicitFilters).length === 0,
        ).length;
        const fallbackToFullVisualScope =
          mode === 'light_tag_ann_fusion' &&
          hasSignal &&
          lastAnnScopedIds.length === fullEligiblePoolCount &&
          tagVariant === 'wrong';

        const includedReasons = topK.map((item, idx) => ({
          productId: extractProductId(item) ?? 'unknown',
          rank: idx + 1,
          recallSources: extractPoolSource(item).recallSources ?? [],
          displayScore: (item.matchSummary as Record<string, unknown>)?.displayScore ?? null,
        }));

        const missedRelevantReasons = query.relevantProductIds
          .filter((id) => !topKProductIds.includes(id))
          .map((id) => {
            const prod = productsById.get(id);
            let reason = 'below_threshold_or_outside_top_k';
            if (
              mode === 'light_tag_ann_fusion' &&
              tagVariant === 'wrong' &&
              profile.brand &&
              !Array.isArray(query.explicitFilters.brandsInclude) &&
              prod?.brand?.toLowerCase() !== profile.brand.toLowerCase()
            ) {
              reason = `filtered_by_wrong_model_brand_tag(${profile.brand})`;
            } else if (!lastAnnScopedIds.includes(id)) {
              reason = 'excluded_before_ann_scope';
            }
            return { productId: id, reason };
          });

        records.push({
          runId: `C1-${String(seq).padStart(3, '0')}`,
          queryId: query.queryId,
          scenario: query.scenario,
          mode,
          stage,
          tagVariant,
          k,
          topKProductIds,
          topKCandidateKeys,
          relevantProductIds: query.relevantProductIds,
          zeroPositiveQuery,
          hits,
          denominator,
          recallAt10,
          hardConstraintViolations: violationDetails.length,
          hardConstraintViolationDetails: violationDetails,
          tagCandidateProductCount:
            mode === 'light_tag_ann_fusion' && hasSignal ? lastAnnScopedIds.length : 0,
          annScopedProductCount: lastAnnScopedIds.length,
          scannedEmbeddingCount: counters.scannedEmbeddingCount,
          annBatchCount: counters.batchCount,
          dedupedProductStyleCount: lastAnnResults.length,
          fallbackToFullVisualScope,
          ...(initialEmptyCount !== undefined ? { initialEmptyQueryResultCount: initialEmptyCount } : {}),
          includedReasons,
          missedRelevantReasons,
          durationMs,
          datasetId: dataset.datasetId,
          datasetKind: dataset.datasetKind,
          seed: dataset.seed,
          embeddingConfig: dataset.embedding,
        });
      }
    }
  }

  const groupSummaries: C1GroupSummary[] = [];
  for (const mode of modes) {
    for (const tagVariant of tagVariants) {
      const subset = records.filter((r) => r.mode === mode && r.tagVariant === tagVariant);
      const positive = subset.filter((r) => !r.zeroPositiveQuery && r.recallAt10 !== null);
      const zeroPos = subset.filter((r) => r.zeroPositiveQuery);
      const macroRecall =
        positive.length > 0
          ? Number(
              (
                positive.reduce((acc, r) => acc + (r.recallAt10 ?? 0), 0) /
                positive.length
              ).toFixed(4),
            )
          : 0;
      groupSummaries.push({
        mode,
        tagVariant,
        evaluatedPositiveQueries: positive.length,
        zeroPositiveQueries: zeroPos.length,
        macroRecallAt10: macroRecall,
        totalHardConstraintViolations: subset.reduce(
          (acc, r) => acc + r.hardConstraintViolations,
          0,
        ),
        meanScannedEmbeddings: Number(
          (
            subset.reduce((acc, r) => acc + r.scannedEmbeddingCount, 0) /
            Math.max(1, subset.length)
          ).toFixed(2),
        ),
        meanDurationMs: Number(
          (
            subset.reduce((acc, r) => acc + r.durationMs, 0) /
            Math.max(1, subset.length)
          ).toFixed(3),
        ),
      });
    }
  }

  const csvPath =
    options?.annotationCsvPath ??
    path.resolve(__dirname, '../../../../docs/a3-zang/c1-annotation-template.csv');
  const templateValidation = fs.existsSync(csvPath)
    ? validateAnnotationCsv(csvPath)
    : undefined;

  return {
    datasetId: dataset.datasetId,
    datasetKind: dataset.datasetKind,
    seed: dataset.seed,
    embedding: dataset.embedding,
    thresholds: dataset.thresholds,
    productionComponents: [
      'LocalProductSearchProviderService (searchFastAnnShoes, searchShoes, recallByTags, fuseCandidates, passesProfileCandidate, scoreFinal, compareVerifiedCandidates)',
      'AnnSearchService (batched cursor scan, cosine similarity, productId:styleId dedup)',
      'StandardProductSearchResultAdapterService',
      'StandardProductSearchSignalsAdapterService',
      'InMemoryCacheStore',
    ],
    replacedDependencies: [
      'PrismaService (in-memory deterministic product + embedding store matching prisma.product.findMany & prisma.productImageEmbedding.findMany)',
      'SearchQueryEmbeddingAdapter (fixed query vectors from c1-synthetic-dataset.json)',
      'CandidateVisualVerificationAdapter (visualVerifyMaxCandidates=0 so deterministic ANN+tag path runs offline without remote VLM calls)',
      'StorageAdapter (noop; local fixture URLs only)',
    ],
    records,
    groupSummaries,
    formalDatasetStatus: {
      status: validation.formalReady ? 'ready' : 'blocked',
      reasons: validation.formalBlockReasons,
      templateValidation,
    },
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const datasetIdx = args.indexOf('--dataset');
  const outIdx = args.indexOf('--out');
  const datasetPath = datasetIdx >= 0 ? args[datasetIdx + 1] : undefined;
  const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined;

  runC1Experiment({ datasetPath })
    .then((output) => {
      const json = JSON.stringify(output, null, 2);
      if (outPath) {
        fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
        fs.writeFileSync(path.resolve(outPath), json + '\n', 'utf8');
      }
      console.log(
        JSON.stringify(
          {
            datasetId: output.datasetId,
            recordCount: output.records.length,
            groupSummaries: output.groupSummaries,
            formalDatasetStatus: output.formalDatasetStatus,
          },
          null,
          2,
        ),
      );
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
