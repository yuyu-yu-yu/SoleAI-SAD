import { Injectable } from '@nestjs/common';
import { performance } from 'node:perf_hooks';
import { CacheStore } from '../interfaces/cache-store.interface';

type Entry = {
  value: unknown;
  expiresAt: number | null;
};

export interface InMemoryCacheStoreStats {
  gets: number;
  hits: number;
  misses: number;
  sets: number;
  deletes: number;
  errors: number;
  bytesRead: number;
  bytesWritten: number;
  lookupLatenciesMs: number[];
}

@Injectable()
export class InMemoryCacheStore implements CacheStore {
  private readonly entries = new Map<string, Entry>();
  private nowFn: () => number = () => Date.now();
  private injectedReadError: Error | null = null;
  private injectedWriteError: Error | null = null;
  private stats: InMemoryCacheStoreStats = this.emptyStats();

  setClock(nowFn: () => number) {
    this.nowFn = nowFn;
  }

  setFaultInjection(faults: {
    readError?: Error | null;
    writeError?: Error | null;
  }) {
    if ('readError' in faults) this.injectedReadError = faults.readError ?? null;
    if ('writeError' in faults) this.injectedWriteError = faults.writeError ?? null;
  }

  getStats(): InMemoryCacheStoreStats {
    return {
      ...this.stats,
      lookupLatenciesMs: [...this.stats.lookupLatenciesMs],
    };
  }

  resetStats() {
    this.stats = this.emptyStats();
  }

  async get<T>(key: string): Promise<T | null> {
    this.stats.gets += 1;
    const startedAt = performance.now();
    try {
      if (this.injectedReadError) {
        this.stats.errors += 1;
        throw this.injectedReadError;
      }
      const entry = this.entries.get(key);
      if (!entry) {
        this.stats.misses += 1;
        return null;
      }
      if (entry.expiresAt !== null && entry.expiresAt < this.nowFn()) {
        this.entries.delete(key);
        this.stats.misses += 1;
        return null;
      }
      this.stats.hits += 1;
      try {
        this.stats.bytesRead += Buffer.byteLength(
          JSON.stringify(entry.value) ?? '',
          'utf8',
        );
      } catch {
        // Ignore unserializable custom objects in unit tests
      }
      return entry.value as T;
    } finally {
      this.stats.lookupLatenciesMs.push(performance.now() - startedAt);
    }
  }

  async set<T>(key: string, value: T, ttlSeconds?: number) {
    this.stats.sets += 1;
    if (this.injectedWriteError) {
      this.stats.errors += 1;
      throw this.injectedWriteError;
    }
    this.entries.set(key, {
      value,
      expiresAt: ttlSeconds ? this.nowFn() + ttlSeconds * 1000 : null,
    });
    try {
      this.stats.bytesWritten += Buffer.byteLength(
        JSON.stringify(value) ?? '',
        'utf8',
      );
    } catch {
      // Ignore unserializable custom objects in unit tests
    }
  }

  async delete(key: string) {
    this.stats.deletes += 1;
    this.entries.delete(key);
  }

  keys(prefix?: string): string[] {
    const now = this.nowFn();
    const out: string[] = [];
    for (const [key, entry] of this.entries.entries()) {
      if (entry.expiresAt !== null && entry.expiresAt < now) {
        this.entries.delete(key);
        continue;
      }
      if (!prefix || key.startsWith(prefix)) {
        out.push(key);
      }
    }
    return out;
  }

  async deleteByPrefix(prefix: string): Promise<number> {
    let deleted = 0;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
        deleted += 1;
      }
    }
    this.stats.deletes += deleted;
    return deleted;
  }

  clear() {
    this.entries.clear();
  }

  private emptyStats(): InMemoryCacheStoreStats {
    return {
      gets: 0,
      hits: 0,
      misses: 0,
      sets: 0,
      deletes: 0,
      errors: 0,
      bytesRead: 0,
      bytesWritten: 0,
      lookupLatenciesMs: [],
    };
  }
}
