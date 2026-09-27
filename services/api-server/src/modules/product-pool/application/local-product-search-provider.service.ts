import { Inject, Injectable } from '@nestjs/common';
import { Product } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { fromJson } from '../../../common/utils/json';
import {
  CandidateVisualVerificationResult,
  ModelAdapter,
  MODEL_ADAPTER,
  ProductProfileResult,
} from '../../../adapters/model/model-adapter.interface';
import {
  CandidateSeed,
  SearchProvider,
} from '../../../adapters/search-provider/search-provider.interface';
import { CandidateSeed, SearchProvider } from '../../../adapters/search-provider/search-provider.interface';
import { StorageAdapter } from '../../../adapters/storage/storage-adapter.interface';
import { OBJECT_STORAGE_ADAPTER } from '../../../adapters/storage/storage.constants';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { AnnSearchResult, AnnSearchService } from './ann-search.service';
import { EMBEDDING_PROVIDER } from './embedding.constants';
import { EmbeddingProvider } from './embedding-provider.interface';
import {
  IMAGE_EMBEDDING_PREPROCESSOR,
  ImageEmbeddingPreprocessor,
} from './image-embedding-preprocessor.interface';

interface RecallCandidate {
  product: Product;
  styleId: string | null;
  recallSources: Set<'tag' | 'ann'>;
  tagMatchScore: number;
  annScore: number;
  businessScore: number;
  initialScore: number;
  embeddingId?: string | null;
  imageRole?: string | null;
  embeddingProvider?: string | null;
}

interface VerifiedCandidate extends RecallCandidate {
  visualVerifyScore: number;
  finalScore: number;
  verification: CandidateVisualVerificationResult;
  coverImageUrl: string;
}

interface PriceStats {
  min: number;
  max: number;
}

@Injectable()
export class LocalProductSearchProviderService implements SearchProvider {
  constructor(
    private readonly prisma: PrismaService,
    private readonly annSearch: AnnSearchService,
    @Inject(EMBEDDING_PROVIDER)
    private readonly embeddingProvider: EmbeddingProvider,
    @Inject(IMAGE_EMBEDDING_PREPROCESSOR)
    private readonly imagePreprocessor: ImageEmbeddingPreprocessor,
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
    assetId?: string;
  }): Promise<CandidateSeed[]> {
    const filters = input.filters ?? {};
    const products = await this.prisma.product.findMany({
      where: { tagStatus: 'verified' },
      take: 1000,
    });
    if (products.length === 0) return [];

    const filteredByUser = this.applyUserFilters(products, filters);
    if (filteredByUser.length === 0) return [];

    const filteredByProfile = this.applyProfileFilters(
      filteredByUser,
      input.profile ?? null,
    );
    const queryEmbedding =
      input.queryEmbedding ?? (await this.buildQueryEmbedding(input));
    const hasStrictModel = Boolean(input.profile?.modelLine);
    const annResults = await this.annSearch.search({
      queryVector: queryEmbedding,
      productIds: filteredByProfile.map((product) => product.id),
      topK: this.config.get<number>('ann.topK') ?? 50,
      minScore: hasStrictModel
        ? 0
        : (this.config.get<number>('ann.minScore') ?? 0.72),
    const profile = input.profile ?? this.profileFromKeywords(input.keywords);
    const queryImageUrl = input.assetId ? await this.getImageUrlForAsset(input.assetId) : null;
    const priceStats = this.computePriceStats(filteredByUser);

    const [tagResults, queryEmbedding] = await Promise.all([
      Promise.resolve(this.recallByTags(filteredByUser, profile, priceStats)),
      input.queryEmbedding
        ? Promise.resolve(input.queryEmbedding)
        : this.buildQueryEmbedding({
            keywords: input.keywords,
            profile,
            queryImageUrl,
          }),
    ]);

    const annResults = await this.recallByAnn({
      queryEmbedding,
      productIds: filteredByUser.map((product) => product.id),
    });
    const fusedCandidates = this.fuseCandidates({
      products: filteredByUser,
      tagResults,
      annResults,
      priceStats,
    });
    if (fusedCandidates.length === 0) return [];

    const scoreByProductId = new Map(
      annResults.map((result) => [result.productId, result.score]),
    );
    const rankedProducts = filteredByProfile
      .filter((product) => scoreByProductId.has(product.id))
    const topCandidates = fusedCandidates
      .sort((a, b) => b.initialScore - a.initialScore)
      .slice(0, this.visualVerifyMaxCandidates());

    const verified = await this.verifyConcurrently(topCandidates, profile, queryImageUrl);
    return verified
      .sort((a, b) => this.compareVerifiedCandidates(a, b, filters))
      .map((candidate) => this.toCandidateSeed(candidate));
  }

  private recallByTags(products: Product[], profile: ProductProfileResult, priceStats: PriceStats) {
    const tagResults = products
      .map((product) => ({
        product,
        styleId: null,
        recallSources: new Set<'tag' | 'ann'>(['tag']),
        tagMatchScore: this.scoreTagMatch(product, profile),
        annScore: 0,
        businessScore: this.scoreBusiness(product, priceStats),
        initialScore: 0,
      }))
      .filter((candidate) => candidate.tagMatchScore >= 0.12 || !this.hasMeaningfulProfile(profile))
      .sort((a, b) => b.tagMatchScore - a.tagMatchScore)
      .slice(0, Math.max(this.annTopK(), this.globalCandidateLimit() * 2));

    const candidates: CandidateSeed[] = [];
    const visualVerifyTopK =
      this.config.get<number>('search.visualVerifyTopK') ?? 8;
    const visualVerifyMinConfidence =
      this.config.get<number>('search.visualVerifyMinConfidence') ?? 0.5;
    const queryProfile =
      input.profile ?? this.profileFromKeywords(input.keywords);

    for (let index = 0; index < rankedProducts.length; index += 1) {
      const product = rankedProducts[index];
      const verification =
        index < visualVerifyTopK
          ? await this.model.verifyCandidateVisualMatch({
              queryProfile,
              candidate: {
                title: product.title,
                brand: product.brand,
                modelLine: product.modelLine,
                colorFamily: product.colorFamily,
                colorway: product.colorway,
                imageUrl: product.imagePublicUrl ?? product.sourceImageUrl,
              },
            })
          : this.fastAnnVerification(product);

      if (
        !verification.sameProduct ||
        verification.confidence < visualVerifyMinConfidence
      )
        continue;
    return tagResults.map((candidate) => ({
      ...candidate,
      initialScore: this.scoreInitial(candidate),
    }));
  }

  private async recallByAnn(input: { queryEmbedding: number[]; productIds: string[] }) {
    if (input.queryEmbedding.length === 0) return [];
    return this.annSearch.search({
      queryVector: input.queryEmbedding,
      productIds: input.productIds,
      topK: this.annTopK(),
      minScore: this.annMinScore(),
    });
  }

  private fuseCandidates(input: {
    products: Product[];
    tagResults: RecallCandidate[];
    annResults: AnnSearchResult[];
    priceStats: PriceStats;
  }): RecallCandidate[] {
    const productsById = new Map(input.products.map((product) => [product.id, product]));
    const candidatesByKey = new Map<string, RecallCandidate>();
    const productKeys = new Map<string, string[]>();

    for (const annResult of input.annResults) {
      const product = productsById.get(annResult.productId);
      if (!product) continue;
      const candidate: RecallCandidate = {
        product,
        styleId: annResult.styleId,
        recallSources: new Set<'tag' | 'ann'>(['ann']),
        tagMatchScore: 0,
        annScore: annResult.score,
        businessScore: this.scoreBusiness(product, input.priceStats),
        initialScore: 0,
        embeddingId: annResult.embeddingId,
        imageRole: annResult.imageRole,
        embeddingProvider: annResult.embeddingProvider,
      };
      candidate.initialScore = this.scoreInitial(candidate);
      const key = this.fusionKey(product.id, annResult.styleId);
      candidatesByKey.set(key, candidate);
      productKeys.set(product.id, [...(productKeys.get(product.id) ?? []), key]);
    }

    for (const tagResult of input.tagResults) {
      const existingKey = this.pickBestExistingKey(productKeys.get(tagResult.product.id) ?? [], candidatesByKey);
      const key = existingKey ?? this.fusionKey(tagResult.product.id, null);
      const existing = candidatesByKey.get(key);
      if (existing) {
        existing.recallSources.add('tag');
        existing.tagMatchScore = Math.max(existing.tagMatchScore, tagResult.tagMatchScore);
        existing.initialScore = this.scoreInitial(existing);
      } else {
        const candidate = {
          ...tagResult,
          businessScore: this.scoreBusiness(tagResult.product, input.priceStats),
        };
        candidate.initialScore = this.scoreInitial(candidate);
        candidatesByKey.set(key, candidate);
        productKeys.set(tagResult.product.id, [...(productKeys.get(tagResult.product.id) ?? []), key]);
      }
    }

    return [...candidatesByKey.values()];
  }

  private async verifyConcurrently(
    candidates: RecallCandidate[],
    profile: ProductProfileResult,
    queryImageUrl: string | null,
  ) {
    const concurrency = this.visualVerifyConcurrency();
    const timeoutAt = Date.now() + this.visualVerifyTimeoutMs();
    const results: VerifiedCandidate[] = [];
    let nextIndex = 0;

    const worker = async () => {
      while (nextIndex < candidates.length && Date.now() < timeoutAt) {
        const candidate = candidates[nextIndex];
        nextIndex += 1;
        const verified = await this.verifyOne(candidate, profile, queryImageUrl, timeoutAt);
        if (verified) results.push(verified);
      }
    };

    await Promise.all(
      new Array(Math.min(concurrency, candidates.length)).fill(null).map(() => worker()),
    );

    return results;
  }

  private async verifyOne(
    candidate: RecallCandidate,
    profile: ProductProfileResult,
    queryImageUrl: string | null,
    timeoutAt: number,
  ): Promise<VerifiedCandidate | null> {
    const candidateImageUrl = await this.resolveProductImageUrl(candidate.product);
    const remainingMs = Math.max(1, timeoutAt - Date.now());

    try {
      const verification = await this.withTimeout(
        this.model.verifyCandidateVisualMatch({
          queryProfile: profile,
          queryImageUrl,
          candidate: {
            title: candidate.product.title,
            brand: candidate.product.brand,
            modelLine: candidate.product.modelLine,
            colorFamily: candidate.product.colorFamily,
            colorway: candidate.product.colorway,
            imageUrl: candidateImageUrl,
          },
        }),
        remainingMs,
      );
      if (!verification.sameProduct || verification.confidence < 0.5) return null;

      const visualVerifyScore = this.clamp01(verification.confidence);
      return {
        ...candidate,
        visualVerifyScore,
        finalScore: this.scoreFinal(candidate, visualVerifyScore),
        verification,
        coverImageUrl: candidateImageUrl,
      };
    } catch {
      return null;
    }
  }

  private applyUserFilters(
    products: Product[],
    filters: Record<string, unknown>,
  ) {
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
      if (priceMin !== null && Number.isFinite(amount) && amount < priceMin)
        return false;
      if (priceMax !== null && Number.isFinite(amount) && amount > priceMax)
        return false;
      if (
        platformsInclude.length > 0 &&
        !platformsInclude.includes(product.platform)
      )
        return false;
      if (platformsExclude.includes(product.platform)) return false;
      if (platform && product.platform !== platform) return false;
      if (stockOnly && product.stockStatus !== 'in_stock') return false;
      if (brand && this.normalize(product.brand) !== this.normalize(brand))
        return false;
      if (
        color &&
        !this.normalize(product.colorFamily)?.includes(
          this.normalize(color) ?? '',
        )
      )
        return false;
      return true;
    });
  }

  private applyProfileFilters(
    products: Product[],
    profile: ProductProfileResult | null,
  ) {
    if (!profile) return products;
    const levels = [
      (product: Product) =>
        this.match(product.brand, profile.brand) &&
        this.match(product.modelLine, profile.modelLine) &&
        this.match(product.colorFamily, profile.colorFamily ?? profile.color),
      (product: Product) =>
        this.match(product.brand, profile.brand) &&
        this.match(product.modelLine, profile.modelLine),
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
    profile: ProductProfileResult;
    queryImageUrl: string | null;
  }) {
    const textHint = [
      input.profile.category,
      input.profile.brand,
      input.profile.modelLine,
      input.profile.colorFamily,
      input.profile.colorway,
      input.profile.shoeType,
      input.profile.color,
      ...input.keywords,
    ]
      .filter(Boolean)
      .join(' ');

    const tags = input.profile.raw;
    const embedding =
      input.queryImageUrl && !input.queryImageUrl.startsWith('mock://')
        ? await this.embedQueryImage(input.queryImageUrl, textHint, tags)
        : await this.embeddingProvider.embedText({
            text: textHint,
            tags,
          });
    return embedding.vector;
  }

  private fastAnnVerification(product: ProductWithScore) {
    const confidence = Math.max(0.5, Math.min(0.96, product.annScore));
    return {
      sameProduct: true,
      sameColorway: product.annScore >= 0.78,
      confidence,
      raw: {
        mode: 'ann_fast_path',
        annScore: product.annScore,
        note: 'Skipped per-product visual model verification after top-K to keep MVP search responsive.',
      },
    };
  }

  private async toCandidateSeed(
    product: ProductWithScore,
    verification: {
      sameProduct: boolean;
      sameColorway: boolean;
      confidence: number;
      raw: Record<string, unknown>;
    },
  ): Promise<CandidateSeed> {
    const coverImageUrl = await this.resolveProductImageUrl(product);
    const productRawPayload = fromJson<Record<string, unknown>>(
      product.rawPayloadJson,
      {},
    );
    const attributes = this.asRecord(productRawPayload.attributes);
  private async embedQueryImage(
    imageUrl: string,
    textHint: string,
    tags: Record<string, unknown>,
  ) {
    const preprocessed = await this.imagePreprocessor.preprocess({
      imageUrl,
      role: 'query',
      tags,
    });

    return this.embeddingProvider.embedImage({
      imageUrl: preprocessed.embeddingImageUrl,
      textHint,
      tags: {
        ...tags,
        embeddingPreprocess: {
          strategy: preprocessed.strategy,
          usedOriginalImage: preprocessed.usedOriginalImage,
          metadata: preprocessed.metadata,
        },
      },
    });
  }

  private toCandidateSeed(candidate: VerifiedCandidate): CandidateSeed {
    const product = candidate.product;

    return {
      title: product.title,
      platformName: product.platform,
      amount: product.priceAmount,
      currency: product.currency,
      shopName: product.shopName ?? '',
      shopType: product.shopType ?? 'unknown',
      stockStatus: this.normalizeStockStatus(product.stockStatus),
      coverImageUrl: candidate.coverImageUrl,
      productUrl: product.productUrl,
      matchSummary: {
        sameProduct: candidate.verification.sameProduct,
        sameColorway: candidate.verification.sameColorway,
        annScore: candidate.annScore,
        tagMatchScore: candidate.tagMatchScore,
        visualMatchConfidence: candidate.visualVerifyScore,
        finalScore: candidate.finalScore,
      },
      normalizedAttributes: {
        productId: product.id,
        styleId: candidate.styleId,
        brand: product.brand,
        category: product.category,
        modelLine: product.modelLine,
        colorFamily: product.colorFamily,
        colorway: product.colorway,
        shoeType: product.shoeType,
        material:
          this.toString(attributes.upperMaterial) ??
          this.toString(attributes.soleMaterial),
        upperMaterial: this.toString(attributes.upperMaterial),
        soleMaterial: this.toString(attributes.soleMaterial),
        availableSizes: this.toStringArray(attributes.availableSizes),
        colorOptions: this.toStringArray(attributes.colorOptions),
        articleNumber: this.toString(attributes.articleNumber),
        keywords: fromJson<string[]>(product.keywordsJson, []),
      },
      rawPayload: {
        productPoolSource: {
          provider: 'local_product_pool',
          productId: product.id,
          styleId: candidate.styleId,
          platform: product.platform,
          annProvider: this.config.get<string>('ann.provider') ?? 'sqlite_vec',
          embeddingProvider:
            candidate.embeddingProvider ?? this.config.get<string>('embedding.provider') ?? 'unknown',
          embeddingId: candidate.embeddingId ?? null,
          imageRole: candidate.imageRole ?? null,
          recallSources: [...candidate.recallSources],
          annScore: candidate.annScore,
          tagMatchScore: candidate.tagMatchScore,
          businessScore: candidate.businessScore,
          initialScore: candidate.initialScore,
          finalScore: candidate.finalScore,
          visualVerification: candidate.verification.raw,
        },
        productRawPayload,
      },
      recommendationReason: this.buildRecommendationReason(
        product,
        verification.confidence,
      ),
      recommendationReason: this.buildRecommendationReason(candidate),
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

  private compareProducts(
    a: ProductWithScore,
    b: ProductWithScore,
    filters: Record<string, unknown>,
  ) {
    const sortRule = this.toString(filters.sortRule) ?? 'price_asc';
    if (sortRule === 'relevance_desc') return b.annScore - a.annScore;
    if (sortRule === 'price_desc') {
      const priceDelta = Number(b.priceAmount) - Number(a.priceAmount);
      if (Number.isFinite(priceDelta) && priceDelta !== 0) return priceDelta;
      return b.annScore - a.annScore;
    }
    if (sortRule === 'rating_desc') {
      const ratingDelta = this.ratingScore(b) - this.ratingScore(a);
      if (Number.isFinite(ratingDelta) && ratingDelta !== 0) return ratingDelta;
      return b.annScore - a.annScore;
    }
    if (sortRule === 'delivery_asc') {
      const deliveryDelta = this.deliveryDays(a) - this.deliveryDays(b);
      if (Number.isFinite(deliveryDelta) && deliveryDelta !== 0)
        return deliveryDelta;
      return b.annScore - a.annScore;
    }
    const priceDelta = Number(a.priceAmount) - Number(b.priceAmount);
    if (Number.isFinite(priceDelta) && priceDelta !== 0) return priceDelta;
    return b.annScore - a.annScore;
  }

  private buildRecommendationReason(
    product: ProductWithScore,
    confidence: number,
  ) {
  private async getImageUrlForAsset(assetId: string) {
    const asset = await this.prisma.imageAsset.findUnique({ where: { id: assetId } });
    if (!asset || asset.uploadStatus !== 'uploaded') return null;
    return (
      (await this.storage.getSignedReadUrl?.({
        bucketGroup: asset.bucketGroup,
        objectKey: asset.objectKey,
        expiresSeconds: 900,
      })) ?? null
    );
  }

  private compareVerifiedCandidates(
    a: VerifiedCandidate,
    b: VerifiedCandidate,
    filters: Record<string, unknown>,
  ) {
    const sortRule = this.toString(filters.sortRule) ?? 'price_asc';
    if (sortRule === 'relevance_desc') return b.finalScore - a.finalScore;
    const priceA = Number(a.product.priceAmount);
    const priceB = Number(b.product.priceAmount);
    const priceDelta = priceA - priceB;
    if (sortRule === 'price_desc' && Number.isFinite(priceDelta) && priceDelta !== 0) {
      return -priceDelta;
    }
    if (Number.isFinite(priceDelta) && priceDelta !== 0) return priceDelta;
    return b.finalScore - a.finalScore;
  }

  private scoreTagMatch(product: Product, profile: ProductProfileResult) {
    let score = 0;
    if (this.match(product.brand, profile.brand)) score += 0.3;
    if (this.match(product.modelLine, profile.modelLine)) score += 0.28;
    if (this.match(product.colorFamily, profile.colorFamily ?? profile.color)) score += 0.18;
    if (this.match(product.colorway, profile.colorway)) score += 0.1;
    if (this.match(product.shoeType, profile.shoeType)) score += 0.08;
    if (this.match(product.category, profile.category)) score += 0.06;
    return Number(this.clamp01(score).toFixed(6));
  }

  private scoreBusiness(product: Product, priceStats: PriceStats) {
    const amount = Number(product.priceAmount);
    const priceScore =
      Number.isFinite(amount) && Number.isFinite(priceStats.min) && priceStats.max > priceStats.min
        ? 1 - (amount - priceStats.min) / (priceStats.max - priceStats.min)
        : 0.5;
    const stockScore = product.stockStatus === 'in_stock' ? 1 : product.stockStatus === 'unknown' ? 0.45 : 0;
    const shopScore = /flagship|official|旗舰|官方/i.test(product.shopType ?? product.shopName ?? '')
      ? 1
      : 0.5;
    return Number(this.clamp01(priceScore * 0.35 + stockScore * 0.45 + shopScore * 0.2).toFixed(6));
  }

  private scoreInitial(candidate: Pick<RecallCandidate, 'annScore' | 'tagMatchScore' | 'businessScore'>) {
    return Number(
      this.clamp01(candidate.annScore * 0.55 + candidate.tagMatchScore * 0.35 + candidate.businessScore * 0.1).toFixed(6),
    );
  }

  private scoreFinal(candidate: RecallCandidate, visualVerifyScore: number) {
    return Number(
      this.clamp01(
        candidate.annScore * 0.45 +
          candidate.tagMatchScore * 0.3 +
          visualVerifyScore * 0.15 +
          candidate.businessScore * 0.1,
      ).toFixed(6),
    );
  }

  private buildRecommendationReason(candidate: VerifiedCandidate) {
    const reasons = [
      `综合匹配分 ${candidate.finalScore.toFixed(3)}`,
      `ANN匹配分 ${candidate.annScore.toFixed(3)}`,
      `标签匹配分 ${candidate.tagMatchScore.toFixed(3)}`,
      `视觉复核置信度 ${candidate.visualVerifyScore.toFixed(2)}`,
    ];
    if (candidate.product.stockStatus === 'in_stock') reasons.push('当前标记为有货');
    return reasons;
  }

  private ratingScore(product: Product) {
    const rawPayload = fromJson<Record<string, unknown>>(
      product.rawPayloadJson,
      {},
    );
    const shop = this.asRecord(rawPayload.shop);
    const ratings = this.asRecord(shop.ratings);
    return this.toOptionalNumber(ratings.overall) ?? 0;
  }

  private deliveryDays(product: Product) {
    const rawPayload = fromJson<Record<string, unknown>>(
      product.rawPayloadJson,
      {},
    );
    const fulfillment = this.asRecord(rawPayload.fulfillment);
    const text = this.toString(fulfillment.deliveryTimeText);
    if (!text) return 99;
    if (/明日|次日|24/.test(text)) return 1;
    const match = text.match(/(\d+)\s*天/);
    return match ? Number(match[1]) : 99;
  }

  private normalizeStockStatus(
    value: string,
  ): 'in_stock' | 'out_of_stock' | 'unknown' {
    if (value === 'in_stock' || value === 'out_of_stock') return value;
    return 'unknown';
  private computePriceStats(products: Product[]): PriceStats {
    const prices = products
      .map((product) => Number(product.priceAmount))
      .filter((value) => Number.isFinite(value));
    return {
      min: prices.length > 0 ? Math.min(...prices) : 0,
      max: prices.length > 0 ? Math.max(...prices) : 0,
    };
  }

  private fusionKey(productId: string, styleId: string | null) {
    return `${productId}:${styleId ?? 'product'}`;
  }

  private pickBestExistingKey(keys: string[], candidatesByKey: Map<string, RecallCandidate>) {
    return keys
      .map((key) => ({ key, candidate: candidatesByKey.get(key) }))
      .filter((item): item is { key: string; candidate: RecallCandidate } => Boolean(item.candidate))
      .sort((a, b) => b.candidate.initialScore - a.candidate.initialScore)[0]?.key;
  }

  private hasMeaningfulProfile(profile: ProductProfileResult) {
    return Boolean(profile.brand || profile.modelLine || profile.colorFamily || profile.colorway || profile.shoeType);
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

  private normalizeStockStatus(value: string): 'in_stock' | 'out_of_stock' | 'unknown' {
    if (value === 'in_stock' || value === 'out_of_stock') return value;
    return 'unknown';
  }

  private annTopK() {
    return this.config.get<number>('ann.topK') ?? 50;
  }

  private annMinScore() {
    return this.config.get<number>('ann.minScore') ?? 0.68;
  }

  private globalCandidateLimit() {
    return this.config.get<number>('search.globalCandidateLimit') ?? 30;
  }

  private visualVerifyMaxCandidates() {
    const configured = this.config.get<number>('search.visualVerifyMaxCandidates') ?? this.globalCandidateLimit();
    return Math.max(1, Math.min(this.globalCandidateLimit(), configured));
  }

  private visualVerifyConcurrency() {
    return Math.max(1, this.config.get<number>('search.visualVerifyConcurrency') ?? 10);
  }

  private searchTimeoutMs() {
    return Math.max(1000, this.config.get<number>('search.timeoutMs') ?? 8000);
  }

  private visualVerifyTimeoutMs() {
    const configured = this.config.get<number>('search.visualVerifyTimeoutMs');
    return Math.max(this.searchTimeoutMs(), configured ?? 20000);
  }

  private async withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    return Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        setTimeout(() => reject(new Error('VISUAL_VERIFY_TIMEOUT')), timeoutMs);
      }),
    ]);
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
    return value.filter(
      (item): item is string => typeof item === 'string' && item.length > 0,
    );
  }

  private toString(value: unknown) {
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  private asRecord(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  }

  private match(left?: string | null, right?: string | null) {
    if (!right) return false;
    if (!left) return false;
    const normalizedLeft = this.normalize(left);
    const normalizedRight = this.normalize(right);
    if (!normalizedLeft || !normalizedRight) return false;
    return (
      normalizedLeft.includes(normalizedRight) ||
      normalizedRight.includes(normalizedLeft)
    );
  }

  private normalize(value?: string | null) {
    return value?.trim().toLowerCase() ?? null;
  }

  private clamp01(value: number) {
    if (value < 0) return 0;
    if (value > 1) return 1;
    return value;
  }
}
