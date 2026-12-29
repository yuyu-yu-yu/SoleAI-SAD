import { ConfigService } from '@nestjs/config';
import { Product } from '@prisma/client';
import { CacheScopeRegistryService } from '../../../src/cache/cache-scope-registry.service';
import { InMemoryCacheStore } from '../../../src/cache/implementations/in-memory-cache.store';
import {
  RedisCacheStore,
  RedisConnectionError,
  RedisTimeoutError,
} from '../../../src/cache/implementations/redis-cache.store';
import {
  CachedRankingPayload,
  LocalProductSearchProviderService,
} from '../../../src/modules/product-pool/application/local-product-search-provider.service';
import { StandardProductSearchResultAdapterService } from '../../../src/modules/product-pool/application/standard-product-search-result-adapter.service';
import { StandardProductSearchSignalsAdapterService } from '../../../src/modules/product-pool/application/standard-product-search-signals-adapter.service';

function makeProduct(overrides: Partial<Product> = {}): Product {
  return {
    id: overrides.id ?? 'prod_P',
    importBatchId: null,
    externalId: overrides.id ?? 'prod_P',
    platform: overrides.platform ?? 'taobao',
    title: overrides.title ?? 'Nike Air Force 1 White',
    priceAmount: overrides.priceAmount ?? '199',
    currency: 'CNY',
    stockStatus: overrides.stockStatus ?? 'in_stock',
    shopName: 'Official Shop',
    shopType: 'official',
    productUrl: 'https://example.invalid/item/prod_P',
    sourceImageUrl: 'https://signed.example.invalid/raw-secret-token',
    imageBucketGroup: null,
    imageObjectKey: null,
    imagePublicUrl: 'https://example.invalid/img/prod_P.jpg',
    tagStatus: 'verified',
    brand: 'Nike',
    category: 'shoe',
    modelLine: 'Air Force 1',
    colorFamily: 'white',
    colorway: 'white',
    shoeType: 'lifestyle',
    keywordsJson: JSON.stringify(['nike', 'air force 1', 'white', 'shoe']),
    normalizedTagsJson: JSON.stringify({
      brand: 'Nike',
      category: 'shoe',
      colorFamily: 'white',
    }),
    rawPayloadJson: JSON.stringify({
      secretCheckoutToken: 'MUST_NEVER_BE_CACHED',
      rawChatTranscript: 'user private chat text',
    }),
    tagConfidence: 0.95,
    rowVersion: 1,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

function buildSearchHarness(options: {
  products: Product[];
  mode?: 'off' | 'm0' | 'rows' | 'm1';
  revisionRef?: { value: number };
  store?: InMemoryCacheStore;
  scopeRegistry?: CacheScopeRegistryService;
}) {
  const store = options.store ?? new InMemoryCacheStore();
  const scopeRegistry = options.scopeRegistry ?? new CacheScopeRegistryService();
  const revRef = options.revisionRef ?? { value: 41 };
  const findMany = jest.fn(async (args?: { where?: { id?: { in?: string[] } } }) => {
    const ids = args?.where?.id?.in;
    if (ids) {
      return options.products.filter((p) => ids.includes(p.id));
    }
    return [...options.products];
  });
  const config = new ConfigService({
    cache: {
      mode: options.mode ?? 'm1',
      redisPrefix: 'unit-test',
      redisTimeoutMs: 50,
    },
    ann: { provider: 'sqlite_vec', minScore: 0.1, topK: 50 },
    embedding: {
      provider: 'test',
      modelName: 'test-v1',
      annEmbeddingKind: 'visual',
    },
    search: {
      globalCandidateLimit: 10,
      prefetchLimit: 20,
      resultMinScore: 0.2,
      visualVerifyMaxCandidates: 0,
    },
  });
  const service = new LocalProductSearchProviderService(
    { product: { findMany } } as never,
    { search: jest.fn().mockResolvedValue([]) },
    { buildQueryEmbedding: jest.fn().mockResolvedValue([0.5, 0.5]) },
    new StandardProductSearchResultAdapterService(config),
    new StandardProductSearchSignalsAdapterService(),
    { verifyCandidate: jest.fn() },
    {} as never,
    store,
    config,
    { getRevision: jest.fn(async () => revRef.value) } as never,
    scopeRegistry,
  );
  return { service, store, scopeRegistry, findMany, revRef };
}

const baseProfile = {
  category: 'shoe',
  brand: 'Nike',
  modelLine: 'Air Force 1',
  colorFamily: 'white',
  colorway: 'white',
  shoeType: 'lifestyle',
  size: null,
  color: 'white',
  keywords: ['Nike', 'Air Force 1', 'white'],
  styleTags: [],
  sceneTags: [],
  confidence: 0.95,
  raw: {},
};

describe('Fang cache projection, versioning, TTL, single-flight, and scope isolation', () => {
  it('stores only whitelist ranking projection under versioned key and strips rawPayload/price/URLs', async () => {
    const p = makeProduct({ id: 'prod_P', priceAmount: '199' });
    const q = makeProduct({ id: 'prod_Q', priceAmount: '189' });
    const { service, store } = buildSearchHarness({
      products: [p, q],
      mode: 'm1',
      revisionRef: { value: 41 },
    });

    const first = await service.searchShoes({
      keywords: ['Nike', 'Air Force 1'],
      filters: { priceMax: '200', categoryScope: 'shoe', platformsExclude: ['pdd', 'xianyu'] },
      profile: baseProfile,
      scope: 'scope_alpha',
      limit: 10,
    });
    expect(first.map((c) => c.normalizedAttributes.productId).sort()).toEqual(['prod_P', 'prod_Q']);

    const keys = store.keys();
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^unit-test:sa:v1:rank:scope_alpha:g41:[0-9a-f]{64}$/);

    const cached = await store.get<CachedRankingPayload>(keys[0]);
    expect(cached?.schemaVersion).toBe('sa-rank-v1');
    expect(cached?.scope).toBe('scope_alpha');
    expect(cached?.catalogRevision).toBe(41);
    expect(cached?.rows).toHaveLength(2);

    const serialized = JSON.stringify(cached);
    expect(serialized).not.toContain('MUST_NEVER_BE_CACHED');
    expect(serialized).not.toContain('rawChatTranscript');
    expect(serialized).not.toContain('raw-secret-token');
    expect(serialized).not.toContain('priceAmount');
    expect(serialized).not.toContain('199');
    expect(serialized).not.toContain('https://example.invalid');

    // Set-like filter arrays in different order must hit the exact same key.
    const second = await service.searchShoes({
      keywords: ['Nike', 'Air Force 1'],
      filters: { priceMax: '200', categoryScope: 'shoe', platformsExclude: ['xianyu', 'pdd'] },
      profile: baseProfile,
      scope: 'scope_alpha',
      limit: 10,
    });
    expect(second).toHaveLength(2);
    expect(service.getSearchCacheMetrics().cacheHits).toBe(1);
    expect(service.getSearchCacheMetrics().originBuilds).toBe(1);

    // Sequence-like keywords in different order must NOT collapse into the same key.
    await service.searchShoes({
      keywords: ['Air Force 1', 'Nike'],
      filters: { priceMax: '200', categoryScope: 'shoe', platformsExclude: ['pdd', 'xianyu'] },
      profile: baseProfile,
      scope: 'scope_alpha',
      limit: 10,
    });
    expect(service.getSearchCacheMetrics().originBuilds).toBe(2);
  });

  it('enforces 1200s TTL for non-empty and 120s TTL for empty results, distinguishing null vs []', async () => {
    let now = 1_700_000_000_000;
    const store = new InMemoryCacheStore();
    store.setClock(() => now);
    const p = makeProduct({ id: 'prod_P', priceAmount: '250' });
    const { service } = buildSearchHarness({ products: [p], store, mode: 'm1' });

    // Empty result -> cached for 120 s
    const empty1 = await service.searchShoes({
      keywords: ['Nike'],
      filters: { priceMax: '200', categoryScope: 'shoe' },
      profile: baseProfile,
      scope: 'scope_ttl',
      limit: 10,
    });
    expect(empty1).toEqual([]);
    expect(service.getSearchCacheMetrics().originBuilds).toBe(1);

    now += 119_000;
    const empty2 = await service.searchShoes({
      keywords: ['Nike'],
      filters: { priceMax: '200', categoryScope: 'shoe' },
      profile: baseProfile,
      scope: 'scope_ttl',
      limit: 10,
    });
    expect(empty2).toEqual([]);
    expect(service.getSearchCacheMetrics().cacheHits).toBe(1);
    expect(service.getSearchCacheMetrics().originBuilds).toBe(1);

    // After 120s empty entry expires -> recomputes
    now += 2_000;
    await service.searchShoes({
      keywords: ['Nike'],
      filters: { priceMax: '200', categoryScope: 'shoe' },
      profile: baseProfile,
      scope: 'scope_ttl',
      limit: 10,
    });
    expect(service.getSearchCacheMetrics().originBuilds).toBe(2);

    // Non-empty result -> cached for 1200 s
    const nonEmpty1 = await service.searchShoes({
      keywords: ['Nike'],
      filters: { priceMax: '300', categoryScope: 'shoe' },
      profile: baseProfile,
      scope: 'scope_ttl',
      limit: 10,
    });
    expect(nonEmpty1).toHaveLength(1);
    now += 1_199_000;
    await service.searchShoes({
      keywords: ['Nike'],
      filters: { priceMax: '300', categoryScope: 'shoe' },
      profile: baseProfile,
      scope: 'scope_ttl',
      limit: 10,
    });
    expect(service.getSearchCacheMetrics().cacheHits).toBe(2);
    now += 2_000;
    await service.searchShoes({
      keywords: ['Nike'],
      filters: { priceMax: '300', categoryScope: 'shoe' },
      profile: baseProfile,
      scope: 'scope_ttl',
      limit: 10,
    });
    expect(service.getSearchCacheMetrics().originBuilds).toBe(4);
  });

  it('treats malformed/mismatched cache entries and read/write errors as misses and falls back to origin', async () => {
    const store = new InMemoryCacheStore();
    const p = makeProduct({ id: 'prod_P', priceAmount: '199' });
    const { service } = buildSearchHarness({ products: [p], store, mode: 'm1' });

    const query = {
      keywords: ['Nike'],
      filters: { priceMax: '200', categoryScope: 'shoe' },
      profile: baseProfile,
      scope: 'scope_err',
      limit: 10,
    };

    await service.searchShoes(query);
    const key = service.getSearchCacheMetrics().lastCacheKey!;

    // Inject malformed cache value (wrong schema & scope)
    await store.set(key, { schemaVersion: 'broken', scope: 'other', rows: 'not-array' }, 1200);
    const afterMalformed = await service.searchShoes(query);
    expect(afterMalformed).toHaveLength(1);
    expect(service.getSearchCacheMetrics().malformedCacheMisses).toBe(1);

    // Inject read failure -> still succeeds via origin
    store.setFaultInjection({ readError: new Error('INJECTED_READ_FAIL') });
    const afterReadFail = await service.searchShoes(query);
    expect(afterReadFail).toHaveLength(1);
    expect(service.getSearchCacheMetrics().cacheReadErrors).toBe(1);

    // Inject write failure on cold key -> still returns origin results
    store.clear();
    store.setFaultInjection({ readError: null, writeError: new Error('INJECTED_WRITE_FAIL') });
    const afterWriteFail = await service.searchShoes(query);
    expect(afterWriteFail).toHaveLength(1);
    expect(service.getSearchCacheMetrics().cacheWriteErrors).toBe(1);
  });

  it('coalesces concurrent cold requests per key (single-flight) and clears entry on error', async () => {
    const p = makeProduct({ id: 'prod_P', priceAmount: '199' });
    const { service, findMany } = buildSearchHarness({ products: [p], mode: 'm1' });

    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    let calls = 0;
    findMany.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) await gate;
      return [p];
    });

    const query = {
      keywords: ['Nike'],
      filters: { priceMax: '200', categoryScope: 'shoe' },
      profile: baseProfile,
      scope: 'scope_sf',
      limit: 10,
    };

    const promises = Array.from({ length: 5 }, () => service.searchShoes(query));
    await new Promise((res) => setTimeout(res, 15));
    release();
    const results = await Promise.all(promises);

    expect(results.every((r) => r.length === 1)).toBe(true);
    expect(service.getSearchCacheMetrics().originBuilds).toBe(1);
    expect(service.getSearchCacheMetrics().singleFlightCoalesced).toBe(4);

    // Failure must clear in-flight map so subsequent retry succeeds
    findMany.mockRejectedValueOnce(new Error('TRANSIENT_DB_ERROR'));
    await expect(
      service.searchShoes({ ...query, scope: 'scope_sf_err' }),
    ).rejects.toThrow('TRANSIENT_DB_ERROR');

    findMany.mockResolvedValueOnce([p]);
    const recovered = await service.searchShoes({ ...query, scope: 'scope_sf_err' });
    expect(recovered).toHaveLength(1);
  });

  it('isolates scopes, rejects late fills on revoked scope, and leaves zero residual keys', async () => {
    const store = new InMemoryCacheStore();
    const scopeRegistry = new CacheScopeRegistryService();
    const p = makeProduct({ id: 'prod_P', priceAmount: '199' });
    const { service } = buildSearchHarness({
      products: [p],
      store,
      scopeRegistry,
      mode: 'm1',
    });

    const baseQuery = {
      keywords: ['Nike'],
      filters: { priceMax: '200', categoryScope: 'shoe' },
      profile: baseProfile,
      limit: 10,
    };

    await service.searchShoes({ ...baseQuery, scope: 'scope_A' });
    await service.searchShoes({ ...baseQuery, scope: 'scope_B' });
    expect(store.keys()).toHaveLength(2);

    // Hold a late fill for scope_A while scope_A is revoked
    let releaseLateFill!: () => void;
    const lateFillGate = new Promise<void>((res) => { releaseLateFill = res; });
    service.setBeforeCacheWriteHook(async (ctx) => {
      if (ctx.scope === 'scope_A') await lateFillGate;
    });

    const inFlightLate = service.searchShoes({
      ...baseQuery,
      filters: { priceMax: '250', categoryScope: 'shoe' },
      scope: 'scope_A',
    });
    await new Promise((res) => setTimeout(res, 15));

    const revocation = await scopeRegistry.revokeScope('scope_A', store, 'unit-test:');
    expect(revocation.residualKeysRemaining).toBe(0);

    releaseLateFill();
    await inFlightLate;
    service.setBeforeCacheWriteHook(null);

    // Late fill for scope_A must NOT have written back into store, while scope_B stays cached.
    expect(store.keys('unit-test:sa:v1:rank:scope_A:')).toHaveLength(0);
    expect(store.keys('unit-test:sa:v1:rank:scope_B:')).toHaveLength(1);
  });

  it('RedisCacheStore fails fast on unreachable loopback port without silent Map fallback', async () => {
    const store = new RedisCacheStore({
      url: 'redis://127.0.0.1:1',
      timeoutMs: 40,
    });
    try {
      await expect(store.get('sa:v1:test')).rejects.toThrow(
        /REDIS_CONNECT_ERROR|REDIS_CONNECT_TIMEOUT/,
      );
      const err = await store.set('sa:v1:test', { a: 1 }, 60).catch((e) => e);
      expect(
        err instanceof RedisConnectionError || err instanceof RedisTimeoutError,
      ).toBe(true);
    } finally {
      await store.close();
    }
  });
});
