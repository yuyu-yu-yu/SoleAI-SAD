import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { fromJson } from '../../../common/utils/json';

export interface AnnSearchResult {
  productId: string;
  styleId: string | null;
  imageRole: string;
  rawScore: number;
  score: number;
  passedMinScore: boolean;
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
    this.assertCompatibleEmbeddings(input.queryVector, embeddings);

    const scored = new Map<string, AnnSearchResult>();
    for (const embedding of embeddings) {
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

  private assertCompatibleEmbeddings(
    queryVector: number[],
    embeddings: Array<{ provider: string; dimension: number; productId: string; id: string }>,
  ) {
    const expectedProvider = this.config.get<string>('embedding.provider');
    const expectedDimension = this.config.get<number>('embedding.dimension') ?? queryVector.length;
    if (queryVector.length !== expectedDimension) {
      throw new InternalServerErrorException('ANN_QUERY_VECTOR_DIMENSION_MISMATCH');
    }
    const incompatible = embeddings.find((embedding) => (
      (expectedProvider && embedding.provider !== expectedProvider) ||
      embedding.dimension !== expectedDimension
    ));
    if (incompatible) {
      throw new InternalServerErrorException('ANN_EMBEDDING_REBUILD_REQUIRED');
    }
  }
}
