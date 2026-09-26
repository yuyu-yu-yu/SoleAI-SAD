import { Inject, Injectable } from '@nestjs/common';
import { Product } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { fromJson } from '../../../common/utils/json';
import { ModelAdapter, MODEL_ADAPTER, ProductProfileResult } from '../../../adapters/model/model-adapter.interface';
import { CandidateSeed, SearchProvider } from '../../../adapters/search-provider/search-provider.interface';
import { StorageAdapter } from '../../../adapters/storage/storage-adapter.interface';
import { OBJECT_STORAGE_ADAPTER } from '../../../adapters/storage/storage.constants';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { AnnSearchService } from './ann-search.service';
import { HashEmbeddingProviderService } from './hash-embedding-provider.service';

interface ProductWithScore extends Product {
  annScore: number;
}

@Injectable()
export class LocalProductSearchProviderService implements SearchProvider {
  constructor(
    private readonly prisma: PrismaService,
    private readonly annSearch: AnnSearchService,
    private readonly embeddingProvider: HashEmbeddingProviderService,
    @Inject(MODEL_ADAPTER)
    private readonly model: ModelAdapter,
    @Inject(OBJECT_STORAGE_ADAPTER)
    private readonly storage: StorageAdapter,
    private readonly config: ConfigService,
  ) {}

  async searchShoes(input: {
    keywords: string[];
    filters?: Record<string, unknown>;
    profile?: ProductProfileResult | null;
    queryEmbedding?: number[];
  }): Promise<CandidateSeed[]> {
    const products = await this.prisma.product.findMany({
      where: { tagStatus: 'verified' },
      take: 500,
    });
    if (products.length === 0) return [];

    const filteredByUser = this.applyUserFilters(products, input.filters ?? {});
    if (filteredByUser.length === 0) return [];

    const filteredByProfile = this.applyProfileFilters(filteredByUser, input.profile ?? null);
    const queryEmbedding = input.queryEmbedding ?? (await this.buildQueryEmbedding(input));
    const hasStrictModel = Boolean(input.profile?.modelLine);
    const annResults = await this.annSearch.search({
      queryVector: queryEmbedding,
      productIds: filteredByProfile.map((product) => product.id),
      topK: this.config.get<number>('ann.topK') ?? 50,
      minScore: hasStrictModel ? 0 : this.config.get<number>('ann.minScore') ?? 0.72,
    });

    const scoreByProductId = new Map(annResults.map((result) => [result.productId, result.score]));
    const rankedProducts = filteredByProfile
      .filter((product) => scoreByProductId.has(product.id))
      .map((product) => ({
        ...product,
        annScore: scoreByProductId.get(product.id) ?? 0,
      }))
      .sort((a, b) => this.compareProducts(a, b, input.filters ?? {}))
      .slice(0, 30);

    const candidates: CandidateSeed[] = [];
    for (const product of rankedProducts) {
      const verification = await this.model.verifyCandidateVisualMatch({
        queryProfile: input.profile ?? this.profileFromKeywords(input.keywords),
        candidate: {
          title: product.title,
          brand: product.brand,
          modelLine: product.modelLine,
          colorFamily: product.colorFamily,
          colorway: product.colorway,
          imageUrl: product.imagePublicUrl ?? product.sourceImageUrl,
        },
      });

      if (!verification.sameProduct || verification.confidence < 0.5) continue;

      candidates.push(await this.toCandidateSeed(product, verification));
    }

    return candidates;
  }

  private applyUserFilters(products: Product[], filters: Record<string, unknown>) {
    const priceMin = this.toOptionalNumber(filters.priceMin);
    const priceMax = this.toOptionalNumber(filters.priceMax);
    const platformsInclude = this.toStringArray(filters.platformsInclude);
    const platformsExclude = this.toStringArray(filters.platformsExclude);
    const platform = this.toString(filters.platform);
    const stockOnly = filters.stockOnly === true;
    const brand = this.toString(filters.brand);
    const color = this.toString(filters.color);
    const excludedProductIds = this.toStringArray(filters.excludedProductIds);

    return products.filter((product) => {
      const amount = Number(product.priceAmount);
      if (excludedProductIds.includes(product.id)) return false;
      if (priceMin !== null && Number.isFinite(amount) && amount < priceMin) return false;
      if (priceMax !== null && Number.isFinite(amount) && amount > priceMax) return false;
      if (platformsInclude.length > 0 && !platformsInclude.includes(product.platform)) return false;
      if (platformsExclude.includes(product.platform)) return false;
      if (platform && product.platform !== platform) return false;
      if (stockOnly && product.stockStatus !== 'in_stock') return false;
      if (brand && this.normalize(product.brand) !== this.normalize(brand)) return false;
      if (color && !this.normalize(product.colorFamily)?.includes(this.normalize(color) ?? '')) return false;
      return true;
    });
  }

  private applyProfileFilters(products: Product[], profile: ProductProfileResult | null) {
    if (!profile) return products;
    const levels = [
      (product: Product) =>
        this.match(product.brand, profile.brand) &&
        this.match(product.modelLine, profile.modelLine) &&
        this.match(product.colorFamily, profile.colorFamily ?? profile.color),
      (product: Product) =>
        this.match(product.brand, profile.brand) && this.match(product.modelLine, profile.modelLine),
      (product: Product) => this.match(product.brand, profile.brand),
      () => true,
    ];

    for (const predicate of levels) {
      const hits = products.filter(predicate);
      if (hits.length > 0) return hits;
    }
    return products;
  }

  private async buildQueryEmbedding(input: {
    keywords: string[];
    profile?: ProductProfileResult | null;
  }) {
    const profile = input.profile;
    const embedding = await this.embeddingProvider.embed({
      text: [
        profile?.category,
        profile?.brand,
        profile?.modelLine,
        profile?.colorFamily,
        profile?.colorway,
        profile?.shoeType,
        profile?.color,
        ...input.keywords,
      ]
        .filter(Boolean)
        .join(' '),
      tags: profile?.raw,
    });
    return embedding.vector;
  }

  private async toCandidateSeed(
    product: ProductWithScore,
    verification: { sameProduct: boolean; sameColorway: boolean; confidence: number; raw: Record<string, unknown> },
  ): Promise<CandidateSeed> {
    const coverImageUrl = await this.resolveProductImageUrl(product);

    return {
      title: product.title,
      platformName: product.platform,
      amount: product.priceAmount,
      currency: product.currency,
      shopName: product.shopName ?? '',
      shopType: product.shopType ?? 'unknown',
      stockStatus: this.normalizeStockStatus(product.stockStatus),
      coverImageUrl,
      productUrl: product.productUrl,
      matchSummary: {
        sameProduct: verification.sameProduct,
        sameColorway: verification.sameColorway,
        visualMatchConfidence: verification.confidence,
        annScore: product.annScore,
      },
      normalizedAttributes: {
        productId: product.id,
        brand: product.brand,
        category: product.category,
        modelLine: product.modelLine,
        colorFamily: product.colorFamily,
        colorway: product.colorway,
        shoeType: product.shoeType,
        keywords: fromJson<string[]>(product.keywordsJson, []),
      },
      rawPayload: {
        productPoolSource: {
          provider: 'local_product_pool',
          productId: product.id,
          platform: product.platform,
          annProvider: this.config.get<string>('ann.provider') ?? 'sqlite_vec',
          annScore: product.annScore,
          visualVerification: verification.raw,
        },
        productRawPayload: fromJson<Record<string, unknown>>(product.rawPayloadJson, {}),
      },
      recommendationReason: this.buildRecommendationReason(product, verification.confidence),
    };
  }

  private async resolveProductImageUrl(product: Product) {
    if (product.imageBucketGroup && product.imageObjectKey) {
      const signedUrl = await this.storage.getSignedReadUrl?.({
        bucketGroup: product.imageBucketGroup,
        objectKey: product.imageObjectKey,
        expiresSeconds: 900,
      });
      if (signedUrl && !signedUrl.startsWith('mock://')) return signedUrl;
    }
    return product.imagePublicUrl ?? product.sourceImageUrl ?? '';
  }

  private compareProducts(a: ProductWithScore, b: ProductWithScore, filters: Record<string, unknown>) {
    const sortRule = this.toString(filters.sortRule) ?? 'price_asc';
    if (sortRule === 'relevance_desc') return b.annScore - a.annScore;
    const priceDelta = Number(a.priceAmount) - Number(b.priceAmount);
    if (Number.isFinite(priceDelta) && priceDelta !== 0) return priceDelta;
    return b.annScore - a.annScore;
  }

  private buildRecommendationReason(product: ProductWithScore, confidence: number) {
    const reasons = [
      `ANN匹配分 ${product.annScore.toFixed(3)}`,
      `视觉复核置信度 ${confidence.toFixed(2)}`,
    ];
    if (product.stockStatus === 'in_stock') reasons.push('当前标记为有货');
    return reasons;
  }

  private normalizeStockStatus(value: string): 'in_stock' | 'out_of_stock' | 'unknown' {
    if (value === 'in_stock' || value === 'out_of_stock') return value;
    return 'unknown';
  }

  private profileFromKeywords(keywords: string[]): ProductProfileResult {
    return {
      category: 'running_shoes',
      brand: null,
      modelLine: null,
      colorFamily: null,
      colorway: null,
      shoeType: null,
      size: null,
      color: null,
      styleTags: [],
      sceneTags: [],
      keywords,
      confidence: 0,
      raw: { source: 'keywords_only' },
    };
  }

  private toOptionalNumber(value: unknown) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }

  private toStringArray(value: unknown) {
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  }

  private toString(value: unknown) {
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  private match(left?: string | null, right?: string | null) {
    if (!right) return true;
    if (!left) return false;
    const normalizedLeft = this.normalize(left);
    const normalizedRight = this.normalize(right);
    if (!normalizedLeft || !normalizedRight) return false;
    return normalizedLeft.includes(normalizedRight) || normalizedRight.includes(normalizedLeft);
  }

  private normalize(value?: string | null) {
    return value?.trim().toLowerCase() ?? null;
  }
}
