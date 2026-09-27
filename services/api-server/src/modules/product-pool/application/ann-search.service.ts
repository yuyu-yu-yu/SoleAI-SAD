import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { fromJson } from '../../../common/utils/json';

export interface AnnSearchResult {
  productId: string;
  styleId: string | null;
  imageRole: string;
  score: number;
  embeddingId: string;
  provider: string;
  embeddingProvider: string;
}

@Injectable()
export class AnnSearchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async search(input: {
    queryVector: number[];
    productIds?: string[];
    topK?: number;
    minScore?: number;
  }): Promise<AnnSearchResult[]> {
    const productIds = input.productIds ?? [];
    const embeddings = await this.prisma.productImageEmbedding.findMany({
      where: productIds.length > 0 ? { productId: { in: productIds } } : undefined,
    });

    const scored = new Map<string, AnnSearchResult>();
    for (const embedding of embeddings) {
      const vector = fromJson<number[]>(embedding.vectorJson, []);
      if (vector.length === 0) continue;
      const score = this.cosine(input.queryVector, vector);
      const key = `${embedding.productId}:${embedding.styleId ?? 'product'}`;
      const previous = scored.get(key);
      if (!previous || score > previous.score) {
        scored.set(key, {
          productId: embedding.productId,
          styleId: embedding.styleId,
          imageRole: embedding.imageRole,
          score,
          embeddingId: embedding.id,
          provider: this.config.get<string>('ann.provider') ?? 'sqlite_vec',
          embeddingProvider: embedding.provider,
        });
      }
    }

    const minScore = input.minScore ?? this.config.get<number>('ann.minScore') ?? 0.72;
    const topK = input.topK ?? this.config.get<number>('ann.topK') ?? 50;

    return [...scored.values()]
      .filter((item) => item.score >= minScore)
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
}
