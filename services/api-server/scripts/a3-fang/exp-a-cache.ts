import { fork, ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import configuration from '../../src/common/config/configuration';
import { PersistenceModule } from '../../src/persistence/prisma/persistence.module';
import { PrismaService } from '../../src/persistence/prisma/prisma.service';
import { ProductPoolModule } from '../../src/modules/product-pool/product-pool.module';
import { ProductPoolService } from '../../src/modules/product-pool/application/product-pool.service';
import { CatalogRevisionService } from '../../src/modules/product-pool/application/catalog-revision.service';
import { LocalProductSearchProviderService } from '../../src/modules/product-pool/application/local-product-search-provider.service';
import { SEARCH_QUERY_EMBEDDING_ADAPTER } from '../../src/modules/product-pool/application/search-query-embedding-adapter.interface';
import { CACHE_STORE } from '../../src/cache/cache.constants';
import { A3CacheMode } from '../../src/cache/cache.module';
import { CacheScopeRegistryService } from '../../src/cache/cache-scope-registry.service';
import { InMemoryCacheStore } from '../../src/cache/implementations/in-memory-cache.store';
import { RedisCacheStore } from '../../src/cache/implementations/redis-cache.store';
import {
  createIsolatedSqliteDb,
  RunRecord,
  seedSyntheticShoeProducts,
  summarizeLatencies,
} from './common-harness';

export interface ExpAResult {
  runs: RunRecord[];
  redisInspection: Record<string, unknown>;
  sharingReport: Record<string, unknown>;
  unrelatedUpdateReport: Record<string, unknown>;
  scopeRevocationReport: Record<string, unknown>;
  summaryByPolicyCase: Record<string, Record<string, unknown>>;
}

const POLICIES: Array<{ label: string; mode: A3CacheMode }> = [
  { label: 'Off', mode: 'off' },
  { label: 'M0', mode: 'm0' },
  { label: 'Rows', mode: 'rows' },
  { label: 'M1', mode: 'm1' },
  { label: 'R1', mode: 'r1' },
];

const BUDGET_QUERY = {
  keywords: ['Nike', 'Air Force 1', 'white'],
  filters: { priceMax: '200', categoryScope: 'shoe' },
  profile: {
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
  },
  scope: 'public_catalog',
  limit: 10,
};

async function bootApp(options: {
  databaseUrl: string;
  mode: A3CacheMode;
  redisUrl?: string;
  redisPrefix: string;
  sharedInMemoryStore?: InMemoryCacheStore;
}): Promise<{
  mod: TestingModule;
  prisma: PrismaService;
  pool: ProductPoolService;
  catalogRev: CatalogRevisionService;
  search: LocalProductSearchProviderService;
  store: InMemoryCacheStore | RedisCacheStore;
  scopeRegistry: CacheScopeRegistryService;
}> {
  process.env.DATABASE_URL = options.databaseUrl;
  process.env.A3_CACHE_MODE = options.mode;
  process.env.A3_ALLOW_LEGACY_CACHE_MODES = 'true';
  process.env.A3_REDIS_URL = options.redisUrl ?? '';
  process.env.A3_REDIS_PREFIX = options.redisPrefix;
  process.env.A3_REDIS_TIMEOUT_MS = '50';
  process.env.VISUAL_VERIFY_MAX_CANDIDATES = '0';
  process.env.SEARCH_RESULT_MIN_SCORE = '0.2';
  process.env.ANN_MIN_SCORE = '0.1';
  process.env.EMBEDDING_DIMENSION = '4';

  const builder = Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, load: [configuration] }),
      PersistenceModule,
      ProductPoolModule,
    ],
  })
    .overrideProvider(SEARCH_QUERY_EMBEDDING_ADAPTER)
    .useValue({ buildQueryEmbedding: async () => [0.9, 0.1, 0.1, 0.1] });

  if (options.sharedInMemoryStore && options.mode !== 'r1') {
    builder.overrideProvider(CACHE_STORE).useValue(options.sharedInMemoryStore);
  }

  const mod = await builder.compile();

  return {
    mod,
    prisma: mod.get(PrismaService),
    pool: mod.get(ProductPoolService),
    catalogRev: mod.get(CatalogRevisionService),
    search: mod.get(LocalProductSearchProviderService),
    store: mod.get<InMemoryCacheStore | RedisCacheStore>(CACHE_STORE),
    scopeRegistry: mod.get(CacheScopeRegistryService),
  };
}

function membersOf(seeds: Array<{ normalizedAttributes: Record<string, unknown> }>) {
  return seeds
    .map((s) => String(s.normalizedAttributes.productId ?? ''))
    .sort();
}

function sameMembers(actual: string[], expected: string[]) {
  return (
    actual.length === expected.length &&
    [...actual].sort().every((v, i) => v === [...expected].sort()[i])
  );
}

class ForkedWorkerClient {
  private readonly child: ChildProcess;
  private reqCounter = 0;
  private readonly pending = new Map<
    string,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();

  private constructor(child: ChildProcess) {
    this.child = child;
    this.child.on('message', (msg: Record<string, unknown>) => {
      const id = typeof msg.id === 'string' ? msg.id : null;
      if (!id) return;
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (msg.ok) entry.resolve(msg);
      else entry.reject(new Error(String(msg.error ?? 'WORKER_ERROR')));
    });
  }

  static async spawn(env: Record<string, string>): Promise<ForkedWorkerClient> {
    const workerPath = path.join(__dirname, 'exp-a-worker.ts');
    const child = fork(workerPath, [], {
      cwd: path.resolve(__dirname, '../..'),
      execArgv: [
        '-r',
        'ts-node/register/transpile-only',
      ],
      env: {
        ...process.env,
        TS_NODE_PROJECT: path.resolve(__dirname, '../../tsconfig.json'),
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
    const stderrChunks: string[] = [];
    child.stderr?.on('data', (chunk) => stderrChunks.push(chunk.toString('utf8')));

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`WORKER_READY_TIMEOUT: ${stderrChunks.join('')}`));
      }, 15_000);
      child.once('message', (msg: Record<string, unknown>) => {
        if (msg.type === 'ready') {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`WORKER_EXITED_EARLY:${code}:${stderrChunks.join('')}`));
      });
    });

    return new ForkedWorkerClient(child);
  }

  async send(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = `req_${++this.reqCounter}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.send({ ...payload, id });
    });
  }

  async shutdown() {
    try {
      await this.send({ cmd: 'shutdown' });
    } catch {
      this.child.kill('SIGKILL');
    }
  }
}

export async function runExperimentA(options: {
  redisUrl: string | null;
  reps?: number;
}): Promise<ExpAResult> {
  const reps = options.reps ?? 10;
  const runs: RunRecord[] = [];
  const summaryByPolicyCase: Record<string, Record<string, unknown>> = {};
  let redisInspection: Record<string, unknown> = { available: false };

  // ---- 0. Real Redis self-check & inspection ----
  if (options.redisUrl) {
    const db = createIsolatedSqliteDb('redis-inspect');
    const prefix = `inspect_${Date.now()}`;
    const app = await bootApp({
      databaseUrl: db.databaseUrl,
      mode: 'r1',
      redisUrl: options.redisUrl,
      redisPrefix: prefix,
    });
    try {
      const redis = app.store as RedisCacheStore;
      const pingReply = await redis.ping();
      const maxMem = await redis.configGet('maxmemory');
      const maxPolicy = await redis.configGet('maxmemory-policy');
      const saveCfg = await redis.configGet('save');
      const appendonly = await redis.configGet('appendonly');

      await seedSyntheticShoeProducts(app.prisma, [
        { id: 'P', platform: 'taobao', price: '199' },
        { id: 'Q', platform: 'tmall', price: '189' },
      ]);
      await app.catalogRev.setRevisionForTest(41);
      await app.search.searchShoes(BUDGET_QUERY);
      const sampleKey = app.search.getSearchCacheMetrics().lastCacheKey!;
      const sampleType = await redis.typeOf(sampleKey);
      const sampleTtl = await redis.ttl(sampleKey);
      const sampleRaw = await redis.getRawString(sampleKey);

      // Empty key inspection (TTL = 120s)
      await app.search.searchShoes({
        ...BUDGET_QUERY,
        filters: { priceMax: '100', categoryScope: 'shoe' },
      });
      const emptyKey = app.search.getSearchCacheMetrics().lastCacheKey!;
      const emptyTtl = await redis.ttl(emptyKey);
      const emptyRaw = await redis.getRawString(emptyKey);

      // Verify disconnect fallback to origin (NOT silent Map!)
      await redis.close();
      app.search.resetSearchCacheMetrics();
      const afterDisconnect = await app.search.searchShoes(BUDGET_QUERY);
      const disconnectMetrics = app.search.getSearchCacheMetrics();

      // Reconnect fresh Redis client to clean up inspect keys
      const cleanupClient = new RedisCacheStore({ url: options.redisUrl, timeoutMs: 200 });
      await cleanupClient.deleteByPrefix(`${prefix}:`);
      await cleanupClient.close();

      redisInspection = {
        available: true,
        pingReply,
        config: {
          maxmemory: maxMem.maxmemory ?? null,
          maxmemoryPolicy: maxPolicy['maxmemory-policy'] ?? null,
          save: saveCfg.save ?? null,
          appendonly: appendonly.appendonly ?? null,
        },
        sampleNonEmptyEntry: {
          keyPattern: sampleKey.replace(prefix, '<run_prefix>'),
          type: sampleType,
          ttlSecondsObserved: sampleTtl,
          byteLength: sampleRaw ? Buffer.byteLength(sampleRaw, 'utf8') : 0,
          containsPriceOrRawPayload: sampleRaw
            ? /199|189|priceAmount|rawPayload|example\.invalid/.test(sampleRaw)
            : false,
          redactedSampleValue: sampleRaw ? JSON.parse(sampleRaw) : null,
        },
        sampleEmptyEntry: {
          keyPattern: emptyKey.replace(prefix, '<run_prefix>'),
          ttlSecondsObserved: emptyTtl,
          redactedSampleValue: emptyRaw ? JSON.parse(emptyRaw) : null,
        },
        disconnectOriginFallback: {
          returnedMembers: membersOf(afterDisconnect),
          cacheReadErrors: disconnectMetrics.cacheReadErrors,
          originBuilds: disconnectMetrics.originBuilds,
          silentMapFallbackUsed: false,
        },
      };
    } finally {
      await app.mod.close();
      db.cleanup();
    }
  }

  // ---- 1. A1, A2, A3 across Off, M0, Rows, M1, R1 (10 isolated runs each) ----
  for (const policy of POLICIES) {
    if (policy.mode === 'r1' && !options.redisUrl) {
      for (const caseId of ['A1', 'A2', 'A3', 'A4']) {
        runs.push({
          runId: `${caseId}-${policy.label}-blocked`,
          case: caseId,
          kind: 'cache_policy',
          policy: policy.label,
          expected: 'real Redis R1 execution',
          observed: null,
          status: 'blocked',
          durationMs: 0,
          reason: 'LOCAL_REDIS_UNAVAILABLE',
        });
      }
      continue;
    }

    // --- A1: Price rise P: 199 -> 219 ---
    let a1Pass = 0;
    let a1WarmHits = 0;
    let a1HistPreserved = 0;
    for (let rep = 1; rep <= reps; rep += 1) {
      const started = performance.now();
      const db = createIsolatedSqliteDb(`a1-${policy.label}-${rep}`);
      const prefix = `a1_${policy.label}_${rep}_${Date.now()}`;
      const app = await bootApp({
        databaseUrl: db.databaseUrl,
        mode: policy.mode,
        redisUrl: options.redisUrl ?? undefined,
        redisPrefix: prefix,
      });
      try {
        await seedSyntheticShoeProducts(app.prisma, [
          { id: 'P', platform: 'taobao', price: '199' },
          { id: 'Q', platform: 'tmall', price: '189' },
        ]);
        // Warm cache + prove cache hit before mutation (except Off)
        const warm1 = await app.search.searchShoes(BUDGET_QUERY);
        const warm2 = await app.search.searchShoes(BUDGET_QUERY);
        const preHit =
          policy.mode === 'off'
            ? true
            : app.search.getSearchCacheMetrics().cacheHits >= 1;
        if (preHit) a1WarmHits += 1;

        // Record historical snapshot with price 199 before mutation
        await app.prisma.imageAsset.create({
          data: {
            id: 'a_hist', assetGroupId: 'g_hist', variantType: 'demo_asset',
            bucketGroup: 'b', objectKey: 'k', uploadStatus: 'registered',
          },
        });
        await app.prisma.querySession.create({
          data: {
            id: 's_hist', assetId: 'a_hist', status: 'ready', stage: 'candidate_ready',
            entrySource: 'exp_a1', categoryHint: 'shoe', currentTurnIndex: 0, revision: 0,
            candidateSnapshots: {
              create: {
                id: 'snap_hist', turnIndex: 0, degraded: false, appliedFilterJson: '{}',
                items: {
                  create: warm1.map((c, idx) => ({
                    id: `ci_${idx}`, title: c.title, platformName: c.platformName,
                    amount: c.amount, stockStatus: c.stockStatus, rank: idx + 1,
                    normalizedAttributesJson: JSON.stringify(c.normalizedAttributes),
                  })),
                },
              },
            },
          },
        });

        // Price rise P: 199 -> 219 via real ProductPoolService
        const revBefore = await app.catalogRev.getRevision();
        await app.pool.updateProduct('P', { priceAmount: '219' });
        const revAfter = await app.catalogRev.getRevision();

        const after = await app.search.searchShoes(BUDGET_QUERY);
        const histItemP = await app.prisma.candidateItem.findFirst({
          where: { snapshotId: 'snap_hist', title: { contains: 'P' } },
        });
        const histPricePreserved = histItemP?.amount === '199';
        if (histPricePreserved) a1HistPreserved += 1;

        const actualMembers = membersOf(after);
        const passed =
          preHit &&
          sameMembers(actualMembers, ['Q']) &&
          histPricePreserved &&
          revAfter === revBefore + 1;
        if (passed) a1Pass += 1;

        runs.push({
          runId: `A1-${policy.label}-r${rep}`,
          case: 'A1',
          kind: policy.mode === 'm0' ? 'baseline_control' : 'cache_policy',
          policy: policy.label,
          rep,
          expected: { members: ['Q'], warmCacheHit: policy.mode !== 'off', historicalSnapshotPriceP: '199' },
          observed: {
            warmMembers: membersOf(warm2),
            preMutationCacheHits: app.search.getSearchCacheMetrics().cacheHits,
            afterMembers: actualMembers,
            afterPrices: after.map((c) => ({ id: c.normalizedAttributes.productId, amount: c.amount })),
            catalogRevBefore: revBefore,
            catalogRevAfter: revAfter,
            historicalSnapshotPriceP: histItemP?.amount ?? null,
          },
          status: passed ? 'pass' : 'fail',
          durationMs: Number((performance.now() - started).toFixed(2)),
        });

        if (policy.mode === 'r1') {
          await (app.store as RedisCacheStore).deleteByPrefix(`${prefix}:`);
        }
      } finally {
        await app.mod.close();
        db.cleanup();
      }
    }
    summaryByPolicyCase[`A1:${policy.label}`] = {
      reps,
      passed: a1Pass,
      failed: reps - a1Pass,
      warmHitProvenCount: a1WarmHits,
      historicalPricePreservedCount: a1HistPreserved,
    };

    // --- A2: Price drop P: 219 -> 179 (from empty cached result) ---
    let a2Pass = 0;
    let a2WarmHits = 0;
    for (let rep = 1; rep <= reps; rep += 1) {
      const started = performance.now();
      const db = createIsolatedSqliteDb(`a2-${policy.label}-${rep}`);
      const prefix = `a2_${policy.label}_${rep}_${Date.now()}`;
      const app = await bootApp({
        databaseUrl: db.databaseUrl,
        mode: policy.mode,
        redisUrl: options.redisUrl ?? undefined,
        redisPrefix: prefix,
      });
      try {
        await seedSyntheticShoeProducts(app.prisma, [
          { id: 'P', platform: 'taobao', price: '219' },
          { id: 'Q', platform: 'tmall', price: '229' },
        ]);
        const warm1 = await app.search.searchShoes(BUDGET_QUERY);
        const warm2 = await app.search.searchShoes(BUDGET_QUERY);
        const preHit =
          policy.mode === 'off'
            ? true
            : app.search.getSearchCacheMetrics().cacheHits >= 1;
        if (preHit) a2WarmHits += 1;

        await app.pool.updateProduct('P', { priceAmount: '179' });
        const after = await app.search.searchShoes(BUDGET_QUERY);
        const actualMembers = membersOf(after);
        const passed =
          warm1.length === 0 &&
          preHit &&
          sameMembers(actualMembers, ['P']) &&
          after[0]?.amount === '179';
        if (passed) a2Pass += 1;

        runs.push({
          runId: `A2-${policy.label}-r${rep}`,
          case: 'A2',
          kind:
            policy.mode === 'm0' || policy.mode === 'rows'
              ? 'baseline_control'
              : 'cache_policy',
          policy: policy.label,
          rep,
          expected: { oldMembers: [], expectedMembers: ['P'], expectedPriceP: '179' },
          observed: {
            warmMembers: membersOf(warm2),
            preMutationCacheHits: app.search.getSearchCacheMetrics().cacheHits,
            afterMembers: actualMembers,
            afterPrices: after.map((c) => ({ id: c.normalizedAttributes.productId, amount: c.amount })),
          },
          status: passed ? 'pass' : 'fail',
          durationMs: Number((performance.now() - started).toFixed(2)),
        });

        if (policy.mode === 'r1') {
          await (app.store as RedisCacheStore).deleteByPrefix(`${prefix}:`);
        }
      } finally {
        await app.mod.close();
        db.cleanup();
      }
    }
    summaryByPolicyCase[`A2:${policy.label}`] = {
      reps,
      passed: a2Pass,
      failed: reps - a2Pass,
      warmHitProvenCount: a2WarmHits,
    };

    // --- A3: Cold start g41, hold old fill (worker1) -> commit P=219 & g42 -> search (worker2) -> release old fill -> search (worker2) ---
    let a3Pass = 0;
    for (let rep = 1; rep <= reps; rep += 1) {
      const started = performance.now();
      const db = createIsolatedSqliteDb(`a3-${policy.label}-${rep}`);
      const prefix = `a3_${policy.label}_${rep}_${Date.now()}`;
      const sharedStore = policy.mode === 'r1' ? undefined : new InMemoryCacheStore();
      const worker1 = await bootApp({
        databaseUrl: db.databaseUrl,
        mode: policy.mode,
        redisUrl: options.redisUrl ?? undefined,
        redisPrefix: prefix,
        sharedInMemoryStore: sharedStore,
      });
      const worker2 = await bootApp({
        databaseUrl: db.databaseUrl,
        mode: policy.mode,
        redisUrl: options.redisUrl ?? undefined,
        redisPrefix: prefix,
        sharedInMemoryStore: sharedStore,
      });
      try {
        await seedSyntheticShoeProducts(worker1.prisma, [
          { id: 'P', platform: 'taobao', price: '199' },
          { id: 'Q', platform: 'tmall', price: '189' },
        ]);
        await worker1.catalogRev.setRevisionForTest(41);

        let enteredHold!: () => void;
        const holdEntered = new Promise<void>((res) => { enteredHold = res; });
        let releaseOldFill!: () => void;
        const oldFillGate = new Promise<void>((res) => { releaseOldFill = res; });
        let heldOnce = false;

        if (policy.mode !== 'off') {
          worker1.search.setBeforeCacheWriteHook(async () => {
            if (!heldOnce) {
              heldOnce = true;
              enteredHold();
              await oldFillGate;
            }
          });
        }

        // 1. Worker 1 starts cold search at g41 and pauses right before writing to cache
        const oldSearchPromise = worker1.search.searchShoes(BUDGET_QUERY);
        if (policy.mode !== 'off') {
          await holdEntered;
        } else {
          await oldSearchPromise;
        }
        const oldKey = worker1.search.getSearchCacheMetrics().lastCacheKey;

        // 2. Commit P=219 & bump g41 -> g42 while Worker 1's old fill is still held
        await worker2.pool.updateProduct('P', { priceAmount: '219' });
        const revNow = await worker2.catalogRev.getRevision();

        // 3. Worker 2 searches after commit (at g42)
        const searchBeforeRelease = await worker2.search.searchShoes(BUDGET_QUERY);
        const newKey = worker2.search.getSearchCacheMetrics().lastCacheKey;

        // 4. Release Worker 1's delayed g41 fill
        if (policy.mode !== 'off') {
          releaseOldFill();
          await oldSearchPromise;
          worker1.search.setBeforeCacheWriteHook(null);
        }

        // 5. Worker 2 searches again at g42
        const searchAfterRelease = await worker2.search.searchShoes(BUDGET_QUERY);
        const membersBefore = membersOf(searchBeforeRelease);
        const membersAfter = membersOf(searchAfterRelease);
        const cacheKeyPolluted =
          policy.mode !== 'off' && oldKey === newKey;
        const passed =
          revNow === 42 &&
          sameMembers(membersBefore, ['Q']) &&
          sameMembers(membersAfter, ['Q']) &&
          !cacheKeyPolluted;
        if (passed) a3Pass += 1;

        runs.push({
          runId: `A3-${policy.label}-r${rep}`,
          case: 'A3',
          kind:
            policy.mode === 'm0' || policy.mode === 'rows'
              ? 'baseline_control'
              : 'cache_policy',
          policy: policy.label,
          rep,
          expected: {
            revAfterCommit: 42,
            membersBeforeRelease: ['Q'],
            membersAfterRelease: ['Q'],
            cacheKeyPolluted: false,
          },
          observed: {
            revAfterCommit: revNow,
            membersBeforeRelease: membersBefore,
            membersAfterRelease: membersAfter,
            cacheKeyPolluted,
            pricesAfterRelease: searchAfterRelease.map((c) => ({
              id: c.normalizedAttributes.productId,
              amount: c.amount,
            })),
          },
          status: passed ? 'pass' : 'fail',
          durationMs: Number((performance.now() - started).toFixed(2)),
        });

        if (policy.mode === 'r1') {
          await (worker2.store as RedisCacheStore).deleteByPrefix(`${prefix}:`);
        }
      } finally {
        await worker1.mod.close();
        await worker2.mod.close();
        db.cleanup();
      }
    }
    summaryByPolicyCase[`A3:${policy.label}`] = {
      reps,
      passed: a3Pass,
      failed: reps - a3Pass,
    };
  }

  // ---- 2. A4: Fault & Restart Resilience (Off control + M1 + R1, 10 runs each sub-scenario) ----
  const a4Policies: Array<{ label: string; mode: A3CacheMode }> = [
    { label: 'Off', mode: 'off' },
    { label: 'M1', mode: 'm1' },
    ...(options.redisUrl ? [{ label: 'R1', mode: 'r1' as A3CacheMode }] : []),
  ];
  const a4Scenarios = [
    'warm_read_failure',
    'cold_write_failure',
    'restart_one_worker',
  ] as const;

  for (const policy of a4Policies) {
    for (const scenario of a4Scenarios) {
      let passCount = 0;
      for (let rep = 1; rep <= reps; rep += 1) {
        const started = performance.now();
        const db = createIsolatedSqliteDb(`a4-${policy.label}-${scenario}-${rep}`);
        const prefix = `a4_${policy.label}_${scenario}_${rep}_${Date.now()}`;
        let app = await bootApp({
          databaseUrl: db.databaseUrl,
          mode: policy.mode,
          redisUrl: options.redisUrl ?? undefined,
          redisPrefix: prefix,
        });
        try {
          await seedSyntheticShoeProducts(app.prisma, [
            { id: 'P', platform: 'taobao', price: '199' },
            { id: 'Q', platform: 'tmall', price: '189' },
          ]);

          let observedMembers: string[] = [];
          let extraObserved: Record<string, unknown> = {};

          if (scenario === 'warm_read_failure') {
            await app.search.searchShoes(BUDGET_QUERY);
            await app.search.searchShoes(BUDGET_QUERY);
            const preHits = app.search.getSearchCacheMetrics().cacheHits;
            if (policy.mode !== 'off') {
              app.store.setFaultInjection({ readError: new Error('INJECTED_WARM_READ_ERROR') });
            }
            const res = await app.search.searchShoes(BUDGET_QUERY);
            observedMembers = membersOf(res);
            extraObserved = {
              preHits,
              cacheReadErrors: app.search.getSearchCacheMetrics().cacheReadErrors,
              originBuilds: app.search.getSearchCacheMetrics().originBuilds,
            };
          } else if (scenario === 'cold_write_failure') {
            if (policy.mode !== 'off') {
              app.store.setFaultInjection({ writeError: new Error('INJECTED_COLD_WRITE_ERROR') });
            }
            const res = await app.search.searchShoes(BUDGET_QUERY);
            observedMembers = membersOf(res);
            extraObserved = {
              cacheWriteErrors: app.search.getSearchCacheMetrics().cacheWriteErrors,
              originBuilds: app.search.getSearchCacheMetrics().originBuilds,
            };
          } else {
            // restart_one_worker: warm worker 1, shut it down, start fresh worker 2 against same DB & Redis
            await app.search.searchShoes(BUDGET_QUERY);
            await app.mod.close();
            app = await bootApp({
              databaseUrl: db.databaseUrl,
              mode: policy.mode,
              redisUrl: options.redisUrl ?? undefined,
              redisPrefix: prefix,
            });
            const res = await app.search.searchShoes(BUDGET_QUERY);
            observedMembers = membersOf(res);
            extraObserved = {
              afterRestartCacheHits: app.search.getSearchCacheMetrics().cacheHits,
              afterRestartOriginBuilds: app.search.getSearchCacheMetrics().originBuilds,
            };
          }

          const passed = sameMembers(observedMembers, ['P', 'Q']);
          if (passed) passCount += 1;

          runs.push({
            runId: `A4-${policy.label}-${scenario}-r${rep}`,
            case: 'A4',
            kind: policy.mode === 'off' ? 'control' : 'fault_resilience',
            policy: policy.label,
            schedule: scenario,
            rep,
            expected: { members: ['P', 'Q'] },
            observed: { members: observedMembers, ...extraObserved },
            status: passed ? 'pass' : 'fail',
            durationMs: Number((performance.now() - started).toFixed(2)),
          });

          if (policy.mode === 'r1') {
            app.store.setFaultInjection({ readError: null, writeError: null });
            await (app.store as RedisCacheStore).deleteByPrefix(`${prefix}:`);
          }
        } finally {
          await app.mod.close();
          db.cleanup();
        }
      }
      summaryByPolicyCase[`A4:${policy.label}:${scenario}`] = {
        reps,
        passed: passCount,
        failed: reps - passCount,
      };
    }
  }

  // ---- 3. Cross-Worker 100-Key Sharing (2 separate child processes, 1->2 & 2->1 with fresh keys) + Unrelated Product Update ----
  const sharingReport: Record<string, unknown> = {};
  const unrelatedUpdateReport: Record<string, unknown> = {};

  const sharingModes: Array<{ label: string; mode: A3CacheMode }> = [
    { label: 'M1', mode: 'm1' },
    ...(options.redisUrl ? [{ label: 'R1', mode: 'r1' as A3CacheMode }] : []),
  ];

  for (const sm of sharingModes) {
    const db = createIsolatedSqliteDb(`sharing-${sm.label}`);
    const prefix = `share_${sm.label}_${Date.now()}`;
    const setupApp = await bootApp({
      databaseUrl: db.databaseUrl,
      mode: 'off',
      redisPrefix: prefix,
    });
    await seedSyntheticShoeProducts(setupApp.prisma, [
      { id: 'P', platform: 'taobao', price: '199' },
      { id: 'Q', platform: 'tmall', price: '189' },
      { id: 'Z_unrelated', platform: 'jd', price: '999', brand: 'Asics', colorFamily: 'blue' },
    ]);
    await setupApp.catalogRev.setRevisionForTest(100);

    const workerEnv = {
      DATABASE_URL: db.databaseUrl,
      A3_CACHE_MODE: sm.mode,
      A3_REDIS_URL: options.redisUrl ?? '',
      A3_REDIS_PREFIX: prefix,
      A3_REDIS_TIMEOUT_MS: '50',
      VISUAL_VERIFY_MAX_CANDIDATES: '0',
      SEARCH_RESULT_MIN_SCORE: '0.2',
      ANN_MIN_SCORE: '0.1',
      EMBEDDING_DIMENSION: '4',
    };
    const worker1 = await ForkedWorkerClient.spawn(workerEnv);
    const worker2 = await ForkedWorkerClient.spawn(workerEnv);

    try {
      const dir12Keys = Array.from({ length: 100 }, (_, i) => ({
        budgetCny: 200 + (i % 25),
        keywordTag: `dir12_k${i}`,
      }));
      const dir21Keys = Array.from({ length: 100 }, (_, i) => ({
        budgetCny: 200 + (i % 25),
        keywordTag: `dir21_fresh_k${i}`,
      }));

      // Direction 1 -> 2
      const t12Start = performance.now();
      const w1Warm = (await worker1.send({
        cmd: 'runBatch',
        scope: 'shared_scope',
        queries: dir12Keys,
        resetMetrics: true,
      })) as Record<string, any>;
      const w2Read = (await worker2.send({
        cmd: 'runBatch',
        scope: 'shared_scope',
        queries: dir12Keys,
        resetMetrics: true,
      })) as Record<string, any>;
      const t12Ms = Number((performance.now() - t12Start).toFixed(2));

      // Direction 2 -> 1 (100 brand-new keys, zero key reuse!)
      const t21Start = performance.now();
      const w2Warm = (await worker2.send({
        cmd: 'runBatch',
        scope: 'shared_scope',
        queries: dir21Keys,
        resetMetrics: true,
      })) as Record<string, any>;
      const w1Read = (await worker1.send({
        cmd: 'runBatch',
        scope: 'shared_scope',
        queries: dir21Keys,
        resetMetrics: true,
      })) as Record<string, any>;
      const t21Ms = Number((performance.now() - t21Start).toFixed(2));

      // Same-process warm read control on Worker 1 (in-process reuse comparison)
      const w1InProcess = (await worker1.send({
        cmd: 'runBatch',
        scope: 'shared_scope',
        queries: dir12Keys,
        resetMetrics: true,
      })) as Record<string, any>;

      // Unrelated product Z price update -> global g bumps 100 -> 101 -> measure invalidation cost across dir12Keys!
      const tUnrelStart = performance.now();
      await setupApp.pool.updateProduct('Z_unrelated', { priceAmount: '950' });
      const revAfterUnrelated = await setupApp.catalogRev.getRevision();
      const w2AfterUnrelated = (await worker2.send({
        cmd: 'runBatch',
        scope: 'shared_scope',
        queries: dir12Keys,
        resetMetrics: true,
      })) as Record<string, any>;
      const tUnrelMs = Number((performance.now() - tUnrelStart).toFixed(2));

      const crossWorkerHits =
        Number(w2Read.metrics.cacheHits) + Number(w1Read.metrics.cacheHits);
      const crossWorkerOriginBuilds =
        Number(w2Read.metrics.originBuilds) + Number(w1Read.metrics.originBuilds);
      const crossWorkerTimeouts =
        Number(w2Read.metrics.cacheReadTimeouts) + Number(w1Read.metrics.cacheReadTimeouts);
      const crossWorkerLookupLatencies = [
        ...(w2Read.metrics.cacheLookupLatenciesMs as number[]),
        ...(w1Read.metrics.cacheLookupLatenciesMs as number[]),
      ];
      const crossWorkerE2eLatencies = [
        ...(w2Read.metrics.endToEndLatenciesMs as number[]),
        ...(w1Read.metrics.endToEndLatenciesMs as number[]),
      ];
      const lookupStats = summarizeLatencies(crossWorkerLookupLatencies);
      const e2eStats = summarizeLatencies(crossWorkerE2eLatencies);

      sharingReport[sm.label] = {
        worker1Pid: w1Warm.pid,
        worker2Pid: w2Read.pid,
        distinctPids: w1Warm.pid !== w2Read.pid,
        direction1To2: {
          warmOriginBuilds: w1Warm.metrics.originBuilds,
          readerHits: w2Read.metrics.cacheHits,
          readerMisses: w2Read.metrics.cacheMisses,
          readerOriginBuilds: w2Read.metrics.originBuilds,
          readerBytesRead: w2Read.storeStats?.bytesRead ?? 0,
          writerBytesWritten: w1Warm.storeStats?.bytesWritten ?? 0,
          readerLookupLatency: summarizeLatencies(w2Read.metrics.cacheLookupLatenciesMs),
          readerEndToEndLatency: summarizeLatencies(w2Read.metrics.endToEndLatenciesMs),
        },
        direction2To1: {
          warmOriginBuilds: w2Warm.metrics.originBuilds,
          readerHits: w1Read.metrics.cacheHits,
          readerMisses: w1Read.metrics.cacheMisses,
          readerOriginBuilds: w1Read.metrics.originBuilds,
          readerBytesRead: w1Read.storeStats?.bytesRead ?? 0,
          writerBytesWritten: w2Warm.storeStats?.bytesWritten ?? 0,
          readerLookupLatency: summarizeLatencies(w1Read.metrics.cacheLookupLatenciesMs),
          readerEndToEndLatency: summarizeLatencies(w1Read.metrics.endToEndLatenciesMs),
        },
        inProcessControlWorker1: {
          lookupSamplesMs: w1InProcess.metrics.cacheLookupLatenciesMs,
          endToEndSamplesMs: w1InProcess.metrics.endToEndLatenciesMs,
          hits: w1InProcess.metrics.cacheHits,
          originBuilds: w1InProcess.metrics.originBuilds,
          lookupLatency: summarizeLatencies(w1InProcess.metrics.cacheLookupLatenciesMs),
          endToEndLatency: summarizeLatencies(w1InProcess.metrics.endToEndLatenciesMs),
        },
        combinedCrossWorker: {
          lookupSamplesMs: crossWorkerLookupLatencies,
          endToEndSamplesMs: crossWorkerE2eLatencies,
          totalReads: 200,
          hits: crossWorkerHits,
          originBuilds: crossWorkerOriginBuilds,
          timeouts: crossWorkerTimeouts,
          lookupLatency: lookupStats,
          endToEndLatency: e2eStats,
          within50msLookupP95Budget: lookupStats.p95Ms <= 50,
        },
      };

      unrelatedUpdateReport[sm.label] = {
        updatedProductId: 'Z_unrelated',
        revAfterUpdate: revAfterUnrelated,
        queriesReEvaluated: 100,
        cacheHitsAfterUnrelatedUpdate: w2AfterUnrelated.metrics.cacheHits,
        originBuildsAfterUnrelatedUpdate: w2AfterUnrelated.metrics.originBuilds,
        endToEndLatency: summarizeLatencies(w2AfterUnrelated.metrics.endToEndLatenciesMs),
      };

      runs.push({
        runId: `A-sharing-${sm.label}-dir12`,
        case: 'A_sharing',
        kind: 'cross_worker_sharing',
        policy: sm.label,
        schedule: 'worker1_to_worker2_100_keys',
        expected:
          sm.mode === 'r1'
            ? { readerHits: 100, readerOriginBuilds: 0, lookupP95MsMax: 50 }
            : { readerHits: 0, readerOriginBuilds: 100 },
        observed: (sharingReport[sm.label] as Record<string, any>).direction1To2,
        status:
          sm.mode === 'r1'
            ? w2Read.metrics.cacheHits === 100 &&
              w2Read.metrics.originBuilds === 0 &&
              summarizeLatencies(w2Read.metrics.cacheLookupLatenciesMs).p95Ms <= 50
              ? 'pass'
              : 'fail'
            : w2Read.metrics.cacheHits === 0 && w2Read.metrics.originBuilds === 100
              ? 'pass'
              : 'fail',
        durationMs: t12Ms,
      });

      runs.push({
        runId: `A-sharing-${sm.label}-dir21`,
        case: 'A_sharing',
        kind: 'cross_worker_sharing',
        policy: sm.label,
        schedule: 'worker2_to_worker1_100_fresh_keys',
        expected:
          sm.mode === 'r1'
            ? { readerHits: 100, readerOriginBuilds: 0, lookupP95MsMax: 50 }
            : { readerHits: 0, readerOriginBuilds: 100 },
        observed: (sharingReport[sm.label] as Record<string, any>).direction2To1,
        status:
          sm.mode === 'r1'
            ? w1Read.metrics.cacheHits === 100 &&
              w1Read.metrics.originBuilds === 0 &&
              summarizeLatencies(w1Read.metrics.cacheLookupLatenciesMs).p95Ms <= 50
              ? 'pass'
              : 'fail'
            : w1Read.metrics.cacheHits === 0 && w1Read.metrics.originBuilds === 100
              ? 'pass'
              : 'fail',
        durationMs: t21Ms,
      });

      runs.push({
        runId: `A-unrelated-update-${sm.label}`,
        case: 'A_unrelated_update',
        kind: 'global_revision_tradeoff',
        policy: sm.label,
        expected: { revBumped: 101, originRebuildsMeasured: 100 },
        observed: unrelatedUpdateReport[sm.label],
        status:
          revAfterUnrelated === 101 &&
          w2AfterUnrelated.metrics.originBuilds === 100
            ? 'pass'
            : 'fail',
        durationMs: tUnrelMs,
      });
    } finally {
      await worker1.shutdown();
      await worker2.shutdown();
      if (sm.mode === 'r1' && options.redisUrl) {
        const cleaner = new RedisCacheStore({ url: options.redisUrl, timeoutMs: 500 });
        await cleaner.deleteByPrefix(`${prefix}:`);
        await cleaner.close();
      }
      await setupApp.mod.close();
      db.cleanup();
    }
  }

  // ---- 4. Scope Revocation & Cross-Scope Isolation (M1 & R1, 10 reps) ----
  const scopeRevocationReport: Record<string, unknown> = {};
  for (const sm of sharingModes) {
    let passCount = 0;
    for (let rep = 1; rep <= reps; rep += 1) {
      const started = performance.now();
      const db = createIsolatedSqliteDb(`scope-${sm.label}-${rep}`);
      const prefix = `scope_${sm.label}_${rep}_${Date.now()}`;
      const app = await bootApp({
        databaseUrl: db.databaseUrl,
        mode: sm.mode,
        redisUrl: options.redisUrl ?? undefined,
        redisPrefix: prefix,
      });
      try {
        await seedSyntheticShoeProducts(app.prisma, [
          { id: 'P', platform: 'taobao', price: '199' },
          { id: 'Q', platform: 'tmall', price: '189' },
        ]);
        await app.search.searchShoes({ ...BUDGET_QUERY, scope: 'user_A' });
        await app.search.searchShoes({ ...BUDGET_QUERY, scope: 'user_B' });

        // Hold late fill on user_A while revoking user_A
        let entered!: () => void;
        const holdEntered = new Promise<void>((r) => { entered = r; });
        let release!: () => void;
        const gate = new Promise<void>((r) => { release = r; });
        app.search.setBeforeCacheWriteHook(async (ctx) => {
          if (ctx.scope === 'user_A') {
            entered();
            await gate;
          }
        });
        const latePromise = app.search.searchShoes({
          ...BUDGET_QUERY,
          filters: { priceMax: '250', categoryScope: 'shoe' },
          scope: 'user_A',
        });
        await holdEntered;

        const revocation = await app.scopeRegistry.revokeScope(
          'user_A',
          app.store,
          `${prefix}:`,
        );
        release();
        await latePromise;
        app.search.setBeforeCacheWriteHook(null);

        const remainingA =
          sm.mode === 'r1'
            ? (await (app.store as RedisCacheStore).scanKeys(`${prefix}:sa:v1:rank:user_A:*`)).length
            : (app.store as InMemoryCacheStore).keys(`${prefix}:sa:v1:rank:user_A:`).length;
        const remainingB =
          sm.mode === 'r1'
            ? (await (app.store as RedisCacheStore).scanKeys(`${prefix}:sa:v1:rank:user_B:*`)).length
            : (app.store as InMemoryCacheStore).keys(`${prefix}:sa:v1:rank:user_B:`).length;

        const passed =
          revocation.residualKeysRemaining === 0 &&
          remainingA === 0 &&
          remainingB === 1;
        if (passed) passCount += 1;

        runs.push({
          runId: `A-scope-revoke-${sm.label}-r${rep}`,
          case: 'A_scope_revocation',
          kind: 'security_isolation',
          policy: sm.label,
          rep,
          expected: { residualUserAKeys: 0, preservedUserBKeys: 1 },
          observed: {
            revocation,
            remainingUserAKeysAfterLateFill: remainingA,
            remainingUserBKeys: remainingB,
          },
          status: passed ? 'pass' : 'fail',
          durationMs: Number((performance.now() - started).toFixed(2)),
        });

        if (sm.mode === 'r1') {
          await (app.store as RedisCacheStore).deleteByPrefix(`${prefix}:`);
        }
      } finally {
        await app.mod.close();
        db.cleanup();
      }
    }
    scopeRevocationReport[sm.label] = { reps, passed: passCount, failed: reps - passCount };
  }

  return {
    runs,
    redisInspection,
    sharingReport,
    unrelatedUpdateReport,
    scopeRevocationReport,
    summaryByPolicyCase,
  };
}
