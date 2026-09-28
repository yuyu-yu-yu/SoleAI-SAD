import {
  BadRequestException,
  GoneException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import crypto from 'node:crypto';
import { CandidateItem, ProductProfileSnapshot } from '@prisma/client';
import {
  SEARCH_PROVIDER,
  CandidateSeed,
  SearchProvider,
} from '../../../adapters/search-provider/search-provider.interface';
import { ProductProfileResult } from '../../../adapters/model/model-adapter.interface';
import { fromJson, toJsonArrayString, toJsonString } from '../../../common/utils/json';
import { createId } from '../../../common/utils/id';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { MoreCandidatesDto } from '../dto/more-candidates.dto';

type JsonRecord = Record<string, unknown>;

@Injectable()
export class CandidatesService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(SEARCH_PROVIDER)
    private readonly searchProvider: SearchProvider,
  ) {}

  async getCurrentCandidates(sessionId: string) {
    const session = await this.prisma.querySession.findUnique({ where: { id: sessionId } });
    if (!session) throw new NotFoundException('SESSION_NOT_FOUND');

    const snapshot = await this.prisma.candidateSnapshot.findFirst({
      where: { sessionId },
      orderBy: { createdAt: 'desc' },
      include: { items: { orderBy: [{ rank: 'asc' }, { amount: 'asc' }] } },
    });
    if (!snapshot) throw new NotFoundException('CANDIDATE_SNAPSHOT_NOT_FOUND');

    const fallbackSnapshot = snapshot.degraded
      ? await this.prisma.fallbackSnapshot.findFirst({
          where: { sessionId },
          orderBy: { createdAt: 'desc' },
        })
      : null;
    const items = snapshot.items.map((item, index) =>
      this.buildCandidateView(item, snapshot.items, index + 1),
    );
    const cursor = await this.findActiveCursor(snapshot.id);

    return {
      candidateSnapshotId: snapshot.id,
      degraded: snapshot.degraded,
      appliedFilter: fromJson<JsonRecord>(snapshot.appliedFilterJson, {}),
      fallback: snapshot.degraded ? this.buildFallbackView(fallbackSnapshot?.payloadJson ?? null) : null,
      cursor: cursor
        ? {
            nextCursor: cursor.id,
            hasMore: !cursor.exhausted,
            offset: cursor.offset,
            limit: cursor.limit,
            expiresAt: cursor.expiresAt.toISOString(),
          }
        : null,
      sortOptions: this.buildSortOptions(),
      searchProgress: this.buildSearchProgress(items),
      requiredInfo: this.buildRequiredInfoView(),
      items,
    };
  }

  async getMoreCandidates(sessionId: string, dto: MoreCandidatesDto) {
    const limit = this.normalizeLimit(dto.limit);
    const context = await this.buildMoreContext(sessionId, dto.cursor, limit);
    if (context.cursor.exhausted) {
      return {
        candidateSnapshotId: context.snapshot.id,
        cursor: this.buildCursorView(context.cursor, context.cursor.offset, context.cursor.offset),
        items: [],
      };
    }
    if (!this.searchProvider.searchMoreShoes) {
      throw new InternalServerErrorException('SEARCH_PROVIDER_DOES_NOT_SUPPORT_MORE_CANDIDATES');
    }

    const moreCandidates = await this.searchProvider.searchMoreShoes({
      keywords: context.keywords,
      filters: context.filterRaw,
      profile: context.profile,
      queryEmbedding: context.queryEmbedding,
      queryImageUrl: null,
      excludeProductKeys: context.excludeProductKeys,
      limit,
    });
    const startRank = context.snapshot.items.length + 1;
    const pageIndex = Math.floor(context.snapshot.items.length / Math.max(context.cursor.limit, 1));
    const createData = moreCandidates.map((item, index) =>
      this.toCandidateCreateData(context.snapshot.id, item, startRank + index, pageIndex),
    );

    if (createData.length > 0) {
      await this.prisma.candidateItem.createMany({ data: createData });
    }

    const newOffset = context.snapshot.items.length + createData.length;
    const exhausted = createData.length < limit;
    const cursor = await this.prisma.candidatePaginationCursor.update({
      where: { id: context.cursor.id },
      data: {
        offset: newOffset,
        limit,
        exhausted,
        rawJson: toJsonString({
          ...fromJson<JsonRecord>(context.cursor.rawJson, {}),
          lastRequest: {
            requestedAt: new Date().toISOString(),
            requestedLimit: limit,
            returnedCount: createData.length,
            previousOffset: context.cursor.offset,
            newOffset,
          },
        }),
      },
    });

    const appendedItems = await this.prisma.candidateItem.findMany({
      where: {
        snapshotId: context.snapshot.id,
        rank: {
          gte: startRank,
          lt: startRank + createData.length,
        },
      },
      orderBy: [{ rank: 'asc' }, { amount: 'asc' }],
    });
    const allItems = [...context.snapshot.items, ...appendedItems];

    return {
      candidateSnapshotId: context.snapshot.id,
      cursor: this.buildCursorView(
        cursor,
        createData.length > 0 ? startRank : newOffset,
        newOffset,
      ),
      items: appendedItems.map((item, index) =>
        this.buildCandidateView(item, allItems, startRank + index),
      ),
    };
  }

  async createPaginationCursorForSnapshot(input: {
    sessionId: string;
    candidateSnapshotId: string;
    preprocessSnapshotId?: string | null;
    filter: Record<string, unknown>;
    offset: number;
    limit?: number;
    sortRule?: string | null;
  }) {
    const limit = this.normalizeLimit(input.limit);
    await this.prisma.candidatePaginationCursor.deleteMany({
      where: { candidateSnapshotId: input.candidateSnapshotId },
    });
    return this.prisma.candidatePaginationCursor.create({
      data: {
        id: createId('cand_cursor'),
        sessionId: input.sessionId,
        candidateSnapshotId: input.candidateSnapshotId,
        preprocessSnapshotId: input.preprocessSnapshotId ?? null,
        filterHash: this.hashFilter(input.filter),
        offset: input.offset,
        limit,
        sortRule: input.sortRule ?? this.toString(input.filter.sortRule),
        exhausted: input.offset < limit,
        expiresAt: this.cursorExpiresAt(),
        rawJson: toJsonString({
          createdBy: 'createPaginationCursorForSnapshot',
          filter: input.filter,
        }),
      },
    });
  }

  async getCandidateDetail(candidateItemId: string) {
    const item = await this.prisma.candidateItem.findUnique({
      where: { id: candidateItemId },
      include: {
        snapshot: {
          include: {
            items: { orderBy: [{ rank: 'asc' }, { amount: 'asc' }] },
          },
        },
      },
    });
    if (!item) throw new NotFoundException('CANDIDATE_ITEM_NOT_FOUND');

    const priceRank = item.snapshot.items.findIndex((candidate) => candidate.id === item.id) + 1;
    const view = this.buildCandidateView(item, item.snapshot.items, priceRank);

    return {
      ...view,
      shop: {
        shopName: item.shopName,
        shopType: item.shopType,
      },
      priceHistoryReference: null,
      deliveryEtaReference: view.commerceMeta.delivery,
    };
  }

  private buildCandidateView(item: CandidateItem, sortedItems: CandidateItem[], priceRank: number) {
    const matchSummary = fromJson<JsonRecord>(item.matchSummaryJson, {});
    const normalizedAttributes = fromJson<JsonRecord>(item.normalizedAttributesJson, {});
    const rawPayload = fromJson<JsonRecord>(item.rawPayloadJson, {});
    const commerceMeta = this.buildCommerceMeta(item, rawPayload);
    const sortSignals = this.buildSortSignals(item, priceRank, matchSummary, commerceMeta);

    return {
      candidateItemId: item.id,
      rank: item.rank ?? priceRank,
      pageIndex: item.pageIndex,
      title: item.title,
      platformName: item.platformName,
      price: { amount: item.amount, currency: item.currency },
      shopName: item.shopName,
      shopType: item.shopType,
      stockStatus: item.stockStatus,
      coverImageUrl: item.coverImageUrl,
      productUrl: item.productUrl,
      matchSummary,
      normalizedAttributes,
      commerceMeta,
      sortSignals,
      rawPayload,
      recommendationReason: fromJson<string[]>(item.recommendationReasonJson, []),
      decisionTags: this.buildDecisionTags(item, priceRank, commerceMeta),
      decisionSupport: this.buildDecisionSupport(item, sortedItems, commerceMeta),
    };
  }

  private buildFallbackView(payloadJson: string | null) {
    return (
      fromJson<JsonRecord | null>(payloadJson, null) ?? {
        degraded: true,
        reason: 'UNKNOWN_FALLBACK',
        userMessage: '当前使用稳定演示候选结果，主链路仍可继续体验。',
      }
    );
  }

  private async buildMoreContext(sessionId: string, cursorId: string | undefined, limit: number) {
    const session = await this.prisma.querySession.findUnique({
      where: { id: sessionId },
      include: {
        profileSnapshot: true,
        filterSnapshots: { orderBy: { createdAt: 'desc' }, take: 1 },
        queryImagePreprocessSnapshots: { orderBy: { createdAt: 'desc' }, take: 1 },
        candidateSnapshots: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          include: { items: { orderBy: [{ rank: 'asc' }, { amount: 'asc' }] } },
        },
      },
    });
    if (!session) throw new NotFoundException('SESSION_NOT_FOUND');

    const snapshot = session.candidateSnapshots[0];
    if (!snapshot) throw new NotFoundException('CANDIDATE_SNAPSHOT_NOT_FOUND');

    const preprocess = session.queryImagePreprocessSnapshots[0];
    if (!preprocess || preprocess.status !== 'ready') {
      throw new BadRequestException('QUERY_IMAGE_PREPROCESS_NOT_READY');
    }

    const queryEmbedding = fromJson<number[]>(preprocess.embeddingVectorJson, [])
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    if (queryEmbedding.length === 0) {
      throw new BadRequestException('QUERY_EMBEDDING_VECTOR_NOT_AVAILABLE');
    }

    const activeFilter = session.filterSnapshots[0] ?? null;
    const filterRaw = activeFilter
      ? fromJson<JsonRecord>(activeFilter.rawJson, {})
      : { sortRule: 'price_asc', stockOnly: false };
    const filterHash = this.hashFilter(filterRaw);
    const cursor = cursorId
      ? await this.prisma.candidatePaginationCursor.findUnique({ where: { id: cursorId } })
      : await this.findActiveCursor(snapshot.id);
    const usableCursor =
      cursor ??
      (await this.createPaginationCursorForSnapshot({
        sessionId,
        candidateSnapshotId: snapshot.id,
        preprocessSnapshotId: preprocess.id,
        filter: filterRaw,
        offset: snapshot.items.length,
        limit,
        sortRule: this.toString(filterRaw.sortRule),
      }));

    this.assertCursorUsable({
      cursor: usableCursor,
      sessionId,
      candidateSnapshotId: snapshot.id,
      preprocessSnapshotId: preprocess.id,
      filterHash,
    });

    const profile = session.profileSnapshot ? this.profileFromSnapshot(session.profileSnapshot) : null;
    const keywords = session.profileSnapshot
      ? fromJson<string[]>(session.profileSnapshot.keywordsJson, [])
      : ['shoe'];

    return {
      session,
      snapshot,
      preprocess,
      cursor: usableCursor,
      profile,
      keywords,
      filterRaw,
      queryEmbedding,
      excludeProductKeys: this.extractReturnedProductKeys(snapshot.items),
    };
  }

  private assertCursorUsable(input: {
    cursor: {
      sessionId: string;
      candidateSnapshotId: string;
      preprocessSnapshotId: string | null;
      filterHash: string;
      expiresAt: Date;
    };
    sessionId: string;
    candidateSnapshotId: string;
    preprocessSnapshotId: string;
    filterHash: string;
  }) {
    if (input.cursor.sessionId !== input.sessionId) {
      throw new BadRequestException('CANDIDATE_CURSOR_SESSION_MISMATCH');
    }
    if (input.cursor.candidateSnapshotId !== input.candidateSnapshotId) {
      throw new GoneException('CANDIDATE_CURSOR_EXPIRED');
    }
    if (input.cursor.preprocessSnapshotId !== input.preprocessSnapshotId) {
      throw new GoneException('CANDIDATE_CURSOR_EXPIRED');
    }
    if (input.cursor.filterHash !== input.filterHash) {
      throw new GoneException('CANDIDATE_CURSOR_EXPIRED');
    }
    if (input.cursor.expiresAt.getTime() < Date.now()) {
      throw new GoneException('CANDIDATE_CURSOR_EXPIRED');
    }
  }

  private async findActiveCursor(candidateSnapshotId: string) {
    return this.prisma.candidatePaginationCursor.findFirst({
      where: {
        candidateSnapshotId,
        expiresAt: { gt: new Date() },
      },
      orderBy: { updatedAt: 'desc' },
    });
  }

  private buildCursorView(
    cursor: {
      id: string;
      offset: number;
      limit: number;
      exhausted: boolean;
      expiresAt: Date;
    },
    fromRank: number,
    toRank: number,
  ) {
    return {
      nextCursor: cursor.id,
      hasMore: !cursor.exhausted,
      offset: cursor.offset,
      limit: cursor.limit,
      returnedRange: {
        from: fromRank,
        to: toRank,
      },
      expiresAt: cursor.expiresAt.toISOString(),
    };
  }

  private toCandidateCreateData(
    snapshotId: string,
    item: CandidateSeed,
    rank: number,
    pageIndex: number,
  ) {
    return {
      id: createId('item'),
      snapshotId,
      title: item.title,
      platformName: item.platformName,
      amount: item.amount,
      currency: item.currency,
      shopName: item.shopName,
      shopType: item.shopType,
      stockStatus: item.stockStatus,
      coverImageUrl: item.coverImageUrl,
      productUrl: item.productUrl,
      matchSummaryJson: toJsonString(item.matchSummary),
      normalizedAttributesJson: toJsonString(item.normalizedAttributes),
      rawPayloadJson: toJsonString(item.rawPayload),
      recommendationReasonJson: toJsonArrayString(item.recommendationReason),
      rank,
      pageIndex,
      productPoolKey: item.productPoolKey ?? this.extractProductPoolKeyFromRawPayload(item.rawPayload),
    };
  }

  private extractReturnedProductKeys(items: CandidateItem[]) {
    return items
      .map((item) => item.productPoolKey ?? this.extractProductPoolKeyFromRawPayload(fromJson<JsonRecord>(item.rawPayloadJson, {})))
      .filter((item): item is string => Boolean(item));
  }

  private extractProductPoolKeyFromRawPayload(rawPayload: JsonRecord) {
    const source = this.asRecord(rawPayload.productPoolSource);
    const productId = this.toString(source.productId);
    if (!productId) return null;
    const styleId = this.toString(source.styleId);
    return `${productId}:${styleId ?? 'product'}`;
  }

  private profileFromSnapshot(snapshot: ProductProfileSnapshot): ProductProfileResult {
    const raw = fromJson<JsonRecord>(snapshot.rawJson, {});
    return {
      category: snapshot.category,
      brand: snapshot.brand,
      modelLine: typeof raw.modelLine === 'string' ? raw.modelLine : null,
      colorFamily: typeof raw.colorFamily === 'string' ? raw.colorFamily : null,
      colorway: typeof raw.colorway === 'string' ? raw.colorway : null,
      shoeType: typeof raw.shoeType === 'string' ? raw.shoeType : null,
      size: snapshot.size,
      color: snapshot.color,
      styleTags: fromJson<string[]>(snapshot.styleTagsJson, []),
      sceneTags: fromJson<string[]>(snapshot.sceneTagsJson, []),
      keywords: fromJson<string[]>(snapshot.keywordsJson, []),
      confidence: snapshot.confidence ?? 0,
      raw,
    };
  }

  private hashFilter(filter: Record<string, unknown>) {
    return crypto.createHash('sha256').update(this.stableJson(filter)).digest('hex');
  }

  private stableJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map((item) => this.stableJson(item)).join(',')}]`;
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${this.stableJson(record[key])}`)
        .join(',')}}`;
    }
    return JSON.stringify(value);
  }

  private cursorExpiresAt() {
    const hours = Number(process.env.CANDIDATE_CURSOR_TTL_HOURS ?? 24);
    const ttlMs = Number.isFinite(hours) && hours > 0 ? hours * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
    return new Date(Date.now() + ttlMs);
  }

  private normalizeLimit(value: unknown) {
    if (value === undefined || value === null) return 30;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) throw new BadRequestException('INVALID_CANDIDATE_MORE_LIMIT');
    return Math.max(1, Math.min(100, parsed));
  }

  private buildSortOptions() {
    return [
      { code: 'relevance_desc', label: '相似度优先', owner: 'backend', default: true },
      { code: 'price_asc', label: '价格从低到高', owner: 'frontend' },
      { code: 'rating_desc', label: '评分从高到低', owner: 'frontend' },
      { code: 'delivery_asc', label: '送达从快到慢', owner: 'frontend' },
    ];
  }

  private buildSearchProgress(
    items: Array<{ platformName: string; candidateItemId: string }>,
  ) {
    const grouped = new Map<string, Array<{ candidateItemId: string }>>();
    for (const item of items) {
      const group = grouped.get(item.platformName) ?? [];
      group.push({ candidateItemId: item.candidateItemId });
      grouped.set(item.platformName, group);
    }

    return {
      mode: 'platform_stream',
      message: '前端可按平台分组逐条展示候选商品，用于承接后端搜索等待时间。',
      platformGroups: [...grouped.entries()].map(([platformName, group]) => ({
        platformName,
        status: 'ready',
        count: group.length,
        itemIds: group.map((item) => item.candidateItemId),
      })),
    };
  }

  private buildRequiredInfoView() {
    return {
      category: 'shoe',
      fields: [
        {
          key: 'shoeSize',
          label: '鞋码',
          type: 'select',
          required: false,
          source: 'user_memory_or_manual',
          options: ['35', '36', '37', '38', '39', '40', '41', '42', '43', '44', '45', '46'],
        },
      ],
    };
  }

  private buildCommerceMeta(item: CandidateItem, rawPayload: JsonRecord) {
    const productRawPayload = this.asRecord(rawPayload.productRawPayload);
    const shop = this.asRecord(productRawPayload.shop);
    const ratings = this.asRecord(shop.ratings);
    const fulfillment = this.asRecord(productRawPayload.fulfillment);
    const attributes = this.asRecord(productRawPayload.attributes);
    const skuOptions = this.asRecord(productRawPayload.skuOptions);
    const skuMatrix = this.asRecord(productRawPayload.skuMatrix);
    const deliveryTimeText = this.toString(fulfillment.deliveryTimeText);
    const serviceLabels = this.toStringArray(fulfillment.serviceLabels);

    return {
      rating: {
        overall: this.toNumberOrNull(ratings.overall),
        productQuality: this.toNumberOrNull(ratings.productQuality),
        logisticsSpeed: this.toNumberOrNull(ratings.logisticsSpeed),
        service: this.toNumberOrNull(ratings.service),
      },
      delivery: {
        shipFrom: this.toString(fulfillment.shipFrom),
        shipTimeText: this.toString(fulfillment.shipTimeText),
        deliveryTimeText,
        deliveryDays: this.parseDeliveryDays(deliveryTimeText),
        freeShipping: fulfillment.freeShipping === true,
        returnShippingInsurance: fulfillment.returnShippingInsurance === true,
        sevenDayNoReasonReturn: fulfillment.sevenDayNoReasonReturn === true,
        serviceLabels,
      },
      sku: {
        availableSizes: this.resolveAvailableSizes(attributes, skuOptions),
        colorOptions: this.resolveColorOptions(attributes, skuOptions),
        hasSkuMatrix: Object.keys(skuMatrix).length > 0,
      },
      payment: {
        checkoutMode: 'external_link',
        productUrl: item.productUrl,
        supportedMethods: [
          { code: 'alipay', label: '支付宝' },
          { code: 'wechat_pay', label: '微信支付' },
          { code: 'unionpay', label: '银联' },
        ],
      },
    };
  }

  private buildSortSignals(
    item: CandidateItem,
    priceRank: number,
    matchSummary: JsonRecord,
    commerceMeta: ReturnType<CandidatesService['buildCommerceMeta']>,
  ) {
    const visualMatchConfidence = this.toNumberOrNull(matchSummary.visualMatchConfidence);
    const annScore = this.toNumberOrNull(matchSummary.annScore);
    const ratingScore = commerceMeta.rating.overall;
    const deliveryDays = commerceMeta.delivery.deliveryDays;

    return {
      backendRank: priceRank,
      priceAmount: Number(item.amount),
      relevanceScore: visualMatchConfidence ?? annScore ?? null,
      visualMatchConfidence,
      annScore,
      ratingScore,
      deliveryDays,
      stockRank: item.stockStatus === 'in_stock' ? 1 : item.stockStatus === 'unknown' ? 2 : 3,
    };
  }

  private buildDecisionTags(
    item: CandidateItem,
    priceRank: number,
    commerceMeta: ReturnType<CandidatesService['buildCommerceMeta']>,
  ) {
    const tags: Array<{ code: string; label: string }> = [];

    if (priceRank === 1) tags.push({ code: 'LOWEST_PRICE', label: '当前最低价' });
    if (item.stockStatus === 'in_stock') tags.push({ code: 'IN_STOCK', label: '有货' });
    if (item.stockStatus === 'unknown') tags.push({ code: 'STOCK_UNKNOWN', label: '库存待确认' });
    if (item.stockStatus === 'out_of_stock') tags.push({ code: 'OUT_OF_STOCK', label: '当前无货' });
    if (item.shopType === 'flagship') tags.push({ code: 'FLAGSHIP', label: '旗舰店' });
    if ((commerceMeta.rating.overall ?? 0) >= 4.7) tags.push({ code: 'HIGH_RATING', label: '高评分' });
    if ((commerceMeta.delivery.deliveryDays ?? 99) <= 2) tags.push({ code: 'FAST_DELIVERY', label: '送达较快' });
    if (commerceMeta.delivery.freeShipping) tags.push({ code: 'FREE_SHIPPING', label: '包邮' });

    return tags;
  }

  private buildDecisionSupport(
    item: CandidateItem,
    sortedItems: CandidateItem[],
    commerceMeta: ReturnType<CandidatesService['buildCommerceMeta']>,
  ) {
    const priceRank = sortedItems.findIndex((candidate) => candidate.id === item.id) + 1;
    const lowest = sortedItems[0] ?? item;
    const priceDelta = Number(item.amount) - Number(lowest.amount);
    const deliveryText = commerceMeta.delivery.deliveryTimeText;
    const availableSizes = commerceMeta.sku.availableSizes;

    return {
      priceRank,
      priceConclusion:
        priceRank === 1 ? '当前候选池最低价。' : `比当前最低价高 ${priceDelta.toFixed(2)} ${item.currency}。`,
      stockConclusion: this.buildStockConclusion(item.stockStatus),
      shopConclusion:
        item.shopType === 'flagship'
          ? '店铺类型为旗舰店，首版可作为更高可信度参考。'
          : '店铺类型不是旗舰店或信息不足，建议结合价格与库存判断。',
      ratingConclusion: commerceMeta.rating.overall
        ? `店铺综合评分 ${commerceMeta.rating.overall.toFixed(1)}。`
        : '暂无稳定评分数据。',
      deliveryConclusion: deliveryText ?? '暂无稳定送达时效数据。',
      sizeConclusion:
        availableSizes.length > 0
          ? `可选鞋码：${availableSizes.join('、')}。`
          : '尺码信息待平台详情页确认。',
      paymentConclusion: item.productUrl
        ? '可跳转商城链接，支付方式在前端先保留支付宝、微信、银联入口。'
        : '暂无可跳转商城链接。',
      priorityReason: this.buildPriorityReason(item, priceRank),
    };
  }

  private buildStockConclusion(stockStatus: string) {
    if (stockStatus === 'in_stock') return '当前标记为有货，适合优先查看。';
    if (stockStatus === 'out_of_stock') return '当前标记为无货，不适合立即下单。';
    return '库存状态未知，建议进入平台后确认。';
  }

  private buildPriorityReason(item: CandidateItem, priceRank: number) {
    if (priceRank === 1 && item.stockStatus === 'in_stock') return '价格最低且有货，当前优先级最高。';
    if (item.stockStatus === 'in_stock') return '当前有货，但价格不是最低。';
    if (priceRank === 1) return '价格最低，但库存状态需要确认。';
    return '可作为备选结果继续比较。';
  }

  private resolveAvailableSizes(attributes: JsonRecord, skuOptions: JsonRecord) {
    const attributeSizes = this.toStringArray(attributes.availableSizes);
    if (attributeSizes.length > 0) return attributeSizes;
    const sizes = Array.isArray(skuOptions.sizes) ? skuOptions.sizes : [];
    return sizes
      .map((item) => this.toString(this.asRecord(item).value))
      .filter((item): item is string => Boolean(item));
  }

  private resolveColorOptions(attributes: JsonRecord, skuOptions: JsonRecord) {
    const attributeColors = this.toStringArray(attributes.colorOptions);
    if (attributeColors.length > 0) return attributeColors;
    const styles = Array.isArray(skuOptions.styles) ? skuOptions.styles : [];
    return styles
      .map((item) => this.toString(this.asRecord(item).name))
      .filter((item): item is string => Boolean(item));
  }

  private parseDeliveryDays(value: string | null) {
    if (!value) return null;
    if (/明日|次日|24/.test(value)) return 1;
    const match = value.match(/(\d+)\s*天/);
    return match ? Number(match[1]) : null;
  }

  private asRecord(value: unknown): JsonRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonRecord : {};
  }

  private toString(value: unknown) {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
  }

  private toStringArray(value: unknown) {
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : [];
  }

  private toNumberOrNull(value: unknown) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }
}
