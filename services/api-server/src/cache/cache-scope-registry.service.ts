import { Injectable } from '@nestjs/common';
import { stableHash } from './cache-key.util';
import { CacheStore } from './interfaces/cache-store.interface';
import { InMemoryCacheStore } from './implementations/in-memory-cache.store';
import { RedisCacheStore } from './implementations/redis-cache.store';

export interface ScopeRevocationResult {
  scope: string;
  indexedKeysDeleted: number;
  scannedKeysDeleted: number;
  residualKeysRemaining: number;
}

@Injectable()
export class CacheScopeRegistryService {
  private readonly revokedScopes = new Set<string>();
  private readonly scopeKeys = new Map<string, Set<string>>();

  deriveScope(input: {
    explicitScope?: string | null;
    userId?: string | null;
    tenantId?: string | null;
  }): string | null {
    if (input.explicitScope && input.explicitScope.trim().length > 0) {
      return this.sanitizeScope(input.explicitScope);
    }
    if (input.tenantId && input.tenantId.trim().length > 0) {
      return `tenant_${stableHash({ tenantId: input.tenantId.trim() }).slice(0, 16)}`;
    }
    if (input.userId && input.userId.trim().length > 0) {
      return `user_${stableHash({ userId: input.userId.trim() }).slice(0, 16)}`;
    }
    return 'public_catalog';
  }

  isScopeRevoked(scope: string): boolean {
    return this.revokedScopes.has(scope);
  }

  trackKey(scope: string, key: string) {
    let keys = this.scopeKeys.get(scope);
    if (!keys) {
      keys = new Set<string>();
      this.scopeKeys.set(scope, keys);
    }
    keys.add(key);
  }

  async revokeScope(
    scope: string,
    store: CacheStore,
    keyPrefix = '',
  ): Promise<ScopeRevocationResult> {
    // 1. Mark revoked immediately so concurrent reads and late fills are blocked first.
    this.revokedScopes.add(scope);

    // 2. Delete all locally indexed keys for this scope.
    const indexed = this.scopeKeys.get(scope);
    let indexedKeysDeleted = 0;
    if (indexed && indexed.size > 0) {
      for (const key of indexed) {
        try {
          await store.delete(key);
          indexedKeysDeleted += 1;
        } catch {
          // Continue sweeping even if individual key delete fails.
        }
      }
      indexed.clear();
    }

    // 3. Sweep backing store by namespace pattern so eviction of local index never leaves residuals.
    let scannedKeysDeleted = 0;
    let residualKeysRemaining = 0;
    const rankPrefix = `${keyPrefix}sa:v1:rank:${scope}:`;
    const recPrefix = `${keyPrefix}sa:v1:rec:${scope}:`;

    if (store instanceof RedisCacheStore) {
      scannedKeysDeleted += await store.deleteByPrefix(rankPrefix);
      scannedKeysDeleted += await store.deleteByPrefix(recPrefix);
      const remainingRank = await store.scanKeys(`${rankPrefix}*`);
      const remainingRec = await store.scanKeys(`${recPrefix}*`);
      residualKeysRemaining = remainingRank.length + remainingRec.length;
    } else if (store instanceof InMemoryCacheStore) {
      scannedKeysDeleted += await store.deleteByPrefix(rankPrefix);
      scannedKeysDeleted += await store.deleteByPrefix(recPrefix);
      residualKeysRemaining =
        store.keys(rankPrefix).length + store.keys(recPrefix).length;
    }

    return {
      scope,
      indexedKeysDeleted,
      scannedKeysDeleted,
      residualKeysRemaining,
    };
  }

  clearRevocation(scope: string) {
    this.revokedScopes.delete(scope);
  }

  reset() {
    this.revokedScopes.clear();
    this.scopeKeys.clear();
  }

  private sanitizeScope(raw: string): string {
    const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, '_');
    return cleaned.length > 0 ? cleaned.slice(0, 64) : 'public_catalog';
  }
}
