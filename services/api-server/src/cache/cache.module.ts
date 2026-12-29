import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CACHE_STORE } from './cache.constants';
import { CacheScopeRegistryService } from './cache-scope-registry.service';
import { InMemoryCacheStore } from './implementations/in-memory-cache.store';
import { RedisCacheStore } from './implementations/redis-cache.store';
import { CacheStore } from './interfaces/cache-store.interface';

export type A3CacheMode = 'off' | 'm0' | 'rows' | 'm1' | 'r1';

@Module({
  providers: [
    InMemoryCacheStore,
    CacheScopeRegistryService,
    {
      provide: RedisCacheStore,
      inject: [ConfigService],
      useFactory: (config: ConfigService): RedisCacheStore | null => {
        const mode = (config.get<string>('cache.mode') ?? 'm1').toLowerCase();
        const redisUrl = config.get<string>('cache.redisUrl');
        if (mode !== 'r1' && !redisUrl) {
          return null;
        }
        if (mode === 'r1' && !redisUrl) {
          throw new Error('A3_REDIS_URL_REQUIRED_FOR_R1_MODE');
        }
        return new RedisCacheStore({
          url: redisUrl!,
          timeoutMs: config.get<number>('cache.redisTimeoutMs') ?? 50,
          maxRetries: config.get<number>('cache.redisMaxRetries') ?? 0,
        });
      },
    },
    {
      provide: CACHE_STORE,
      inject: [ConfigService, InMemoryCacheStore, RedisCacheStore],
      useFactory: (
        config: ConfigService,
        inMemory: InMemoryCacheStore,
        redis: RedisCacheStore | null,
      ): CacheStore => {
        const mode = (config.get<string>('cache.mode') ?? 'm1').toLowerCase();
        const nodeEnv = config.get<string>('runtime.nodeEnv') ?? 'development';
        const allowLegacy =
          config.get<boolean>('cache.allowLegacyModes') === true;

        if ((mode === 'm0' || mode === 'rows') && nodeEnv === 'production' && !allowLegacy) {
          throw new Error(`LEGACY_CACHE_MODE_FORBIDDEN_IN_PRODUCTION:${mode}`);
        }
        if (mode === 'r1') {
          if (!redis) {
            throw new Error('A3_REDIS_STORE_NOT_CONFIGURED_FOR_R1_MODE');
          }
          // R1 strictly binds to real RedisCacheStore; never silently falls back to Map.
          return redis;
        }
        return inMemory;
      },
    },
  ],
  exports: [
    CACHE_STORE,
    InMemoryCacheStore,
    RedisCacheStore,
    CacheScopeRegistryService,
  ],
})
export class CacheModule {}
