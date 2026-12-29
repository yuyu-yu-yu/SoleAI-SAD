import 'reflect-metadata';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import configuration from '../../src/common/config/configuration';
import { PersistenceModule } from '../../src/persistence/prisma/persistence.module';
import { ProductPoolModule } from '../../src/modules/product-pool/product-pool.module';
import { LocalProductSearchProviderService } from '../../src/modules/product-pool/application/local-product-search-provider.service';
import { SEARCH_QUERY_EMBEDDING_ADAPTER } from '../../src/modules/product-pool/application/search-query-embedding-adapter.interface';
import { CACHE_STORE } from '../../src/cache/cache.constants';
import { InMemoryCacheStore } from '../../src/cache/implementations/in-memory-cache.store';
import { RedisCacheStore } from '../../src/cache/implementations/redis-cache.store';

interface WorkerQuery {
  budgetCny: number;
  keywordTag: string;
}

type WorkerMessage =
  | {
      id: string;
      cmd: 'runBatch';
      scope: string;
      queries: WorkerQuery[];
      resetMetrics?: boolean;
    }
  | { id: string; cmd: 'resetMetrics' }
  | { id: string; cmd: 'shutdown' };

async function bootstrap() {
  const mod: TestingModule = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, load: [configuration] }),
      PersistenceModule,
      ProductPoolModule,
    ],
  })
    .overrideProvider(SEARCH_QUERY_EMBEDDING_ADAPTER)
    .useValue({ buildQueryEmbedding: async () => [0.9, 0.1, 0.1, 0.1] })
    .compile();

  const search = mod.get(LocalProductSearchProviderService);
  const store = mod.get<InMemoryCacheStore | RedisCacheStore>(CACHE_STORE);

  process.send?.({ type: 'ready', pid: process.pid });

  process.on('message', async (msg: WorkerMessage) => {
    try {
      if (msg.cmd === 'resetMetrics') {
        search.resetSearchCacheMetrics();
        if (typeof store.resetStats === 'function') store.resetStats();
        process.send?.({ id: msg.id, ok: true });
        return;
      }

      if (msg.cmd === 'shutdown') {
        await mod.close();
        process.send?.({ id: msg.id, ok: true });
        process.exit(0);
      }

      if (msg.cmd === 'runBatch') {
        if (msg.resetMetrics) {
          search.resetSearchCacheMetrics();
          if (typeof store.resetStats === 'function') store.resetStats();
        }
        const memberCounts: number[] = [];
        for (const q of msg.queries) {
          const result = await search.searchShoes({
            keywords: ['Nike', 'Air Force 1', 'white', q.keywordTag],
            filters: {
              priceMax: String(q.budgetCny),
              categoryScope: 'shoe',
            },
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
            scope: msg.scope,
            limit: 10,
          });
          memberCounts.push(result.length);
        }
        const metrics = search.getSearchCacheMetrics();
        const storeStats =
          typeof store.getStats === 'function' ? store.getStats() : null;
        process.send?.({
          id: msg.id,
          ok: true,
          pid: process.pid,
          memberCounts,
          metrics,
          storeStats,
        });
      }
    } catch (error) {
      process.send?.({
        id: msg.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

bootstrap().catch((err) => {
  console.error('[exp-a-worker] fatal:', err);
  process.exit(1);
});
