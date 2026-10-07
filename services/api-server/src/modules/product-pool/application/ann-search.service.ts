import { Inject, Injectable, InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ProductImageEmbedding } from '@prisma/client';
import { CACHE_STORE } from '../../../cache/cache.constants';
import { CacheStore } from '../../../cache/interfaces/cache-store.interface';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { fromJson } from '../../../common/utils/json';
import { AnnSearchInput, AnnSearchPort, AnnSearchResult } from './ann-search-port.interface';

const ANN_EMBEDDINGS_TTL_SECONDS = 30 * 60;

@Injectable()
export class AnnSearchService implements AnnSearchPort {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @Inject(CACHE_STORE)
    private readonly cache: CacheStore,
  ) {}

  async search(input: AnnSearchInput): Promise<AnnSearchResult[]> {
    const productIds = input.productIds ?? [];
    const embeddingKind =
      input.embeddingKind ??
      this.config.get<'visual' | 'multimodal'>('embedding.annEmbeddingKind') ??
      'visual';
    const compatibility = this.embeddingCompatibility(input.queryVector);
    const embeddings = await this.getEmbeddingsForSearch({
      embeddingKind,
      provider: compatibility.provider,
      dimension: compatibility.dimension,
    });
    const productIdSet = productIds.length > 0 ? new Set(productIds) : null;
    const compatibleEmbeddings = productIdSet
      ? embeddings.filter((embedding) => productIdSet.has(embedding.productId))
      : embeddings;

    const scored = new Map<string, AnnSearchResult>();
    for (const embedding of compatibleEmbeddings) {
      const vector = fromJson<number[]>(embedding.vectorJson, []);
      if (vector.length === 0) continue;
      const rawScore = this.cosine(input.queryVector, vector);
      const score = this.normalizeScore(rawScore);
      const key = `${embedding.productId}:${embedding.styleId ?? 'product'}`;
      const previous = scored.get(key);
      if (!previous || score > previous.score) {
        scored.set(key, {
          productId: embedding.productId,
          styleId: embedding.styleId,
          imageRole: embedding.imageRole,
          embeddingKind: embedding.embeddingKind,
          rawScore,
          score,
          passedMinScore: false,
          embeddingId: embedding.id,
          provider: this.config.get<string>('ann.provider') ?? 'sqlite_vec',
          embeddingProvider: embedding.provider,
        });
      }
    }

    const minScore = input.minScore ?? this.config.get<number>('ann.minScore') ?? 0.72;
    const topK = input.topK ?? this.config.get<number>('ann.topK') ?? 50;

    return [...scored.values()]
      .map((item) => ({
        ...item,
        passedMinScore: item.score >= minScore,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  private cosine(a: number[], b: number[]) {
    const length = Math.min(a.length, b.length);
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < length; i += 1) {
      dot += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }
    if (normA === 0 || normB === 0) return 0;
    return Number((dot / (Math.sqrt(normA) * Math.sqrt(normB))).toFixed(6));
  }

  private normalizeScore(rawScore: number) {
    return Number(this.clamp01(rawScore).toFixed(6));
  }

  private clamp01(value: number) {
    if (!Number.isFinite(value)) return 0;
    if (value < 0) return 0;
    if (value > 1) return 1;
    return value;
  }

  private embeddingCompatibility(queryVector: number[]) {
    const expectedProvider = this.config.get<string>('embedding.provider');
    const expectedDimension = this.config.get<number>('embedding.dimension') ?? queryVector.length;
    if (queryVector.length !== expectedDimension) {
      throw new InternalServerErrorException('ANN_QUERY_VECTOR_DIMENSION_MISMATCH');
    }
    return {
      provider: expectedProvider,
      dimension: expectedDimension,
    };
  }

  private async getEmbeddingsForSearch(input: {
    embeddingKind: 'visual' | 'multimodal';
    provider?: string;
    dimension: number;
  }): Promise<ProductImageEmbedding[]> {
    const providerKey = input.provider ?? 'any';
    const key = `ann:embeddings:${input.embeddingKind}:${providerKey}:${input.dimension}`;
    const cached = await this.safeGet<ProductImageEmbedding[]>(key);
    if (cached) return cached;

    const embeddings = await this.prisma.productImageEmbedding.findMany({
      where: {
        embeddingKind: input.embeddingKind,
        ...(input.provider ? { provider: input.provider } : {}),
        dimension: input.dimension,
      },
      orderBy: { id: 'asc' },
    });
    await this.safeSet(key, embeddings, ANN_EMBEDDINGS_TTL_SECONDS);
    return embeddings;
  }

  private async safeGet<T>(key: string): Promise<T | null> {
    try {
      return await this.cache.get<T>(key);
    } catch {
      return null;
    }
  }

  private async safeSet<T>(key: string, value: T, ttlSeconds: number) {
    try {
      await this.cache.set(key, value, ttlSeconds);
    } catch {
      // Cache is an acceleration layer; ANN search must still use SQLite on cache failures.
    }
  }
}
