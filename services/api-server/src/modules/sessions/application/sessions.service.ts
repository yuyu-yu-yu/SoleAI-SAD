import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { createId } from '../../../common/utils/id';
import { toJsonArrayString, toJsonString, fromJson } from '../../../common/utils/json';
import { MockModelAdapterService } from '../../../adapters/model/mock-model-adapter.service';
import { MODEL_ADAPTER, ModelAdapter, ProductProfileResult } from '../../../adapters/model/model-adapter.interface';
import {
  CandidateSeed,
  SEARCH_PROVIDER,
  SearchProvider,
} from '../../../adapters/search-provider/search-provider.interface';
import { FallbackService } from '../../fallback/application/fallback.service';
import { UserMemoryContextService } from '../../user-memory/application/user-memory-context.service';
import { CreateSessionDto } from '../dto/create-session.dto';

interface SearchResult {
  candidates: CandidateSeed[];
  fallback: ReturnType<FallbackService['buildFallbackReason']> | null;
}

interface CreateSessionOptions {
  userId?: string | null;
}

@Injectable()
export class SessionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly model: MockModelAdapterService,
    @Inject(SEARCH_PROVIDER) private readonly searchProvider: SearchProvider,
    @Inject(MODEL_ADAPTER)
    private readonly model: ModelAdapter,
    @Inject(SEARCH_PROVIDER)
    private readonly searchProvider: SearchProvider,
    private readonly fallbackService: FallbackService,
    private readonly userMemoryContext: UserMemoryContextService,
  ) {}

  async createSession(dto: CreateSessionDto, options: CreateSessionOptions = {}) {
    this.validateCreateSessionDto(dto);

    const asset = await this.prisma.imageAsset.findUnique({ where: { id: dto.assetId } });
    if (!asset) throw new NotFoundException('IMAGE_ASSET_NOT_FOUND');

    const sessionId = createId('sess');
    const profile = await this.model.identifyShoe({ assetId: dto.assetId });
    const category = dto.categoryHint ?? 'shoe';
    const userMemoryFilter = options.userId
      ? await this.userMemoryContext.getDefaultFilter(options.userId, category)
      : {};
    const initialFilter: Record<string, unknown> = {
      sortRule: 'price_asc',
      stockOnly: false,
      ...userMemoryFilter,
    };
    const searchResult = await this.searchShoesWithFallback({
      keywords: profile.keywords,
      profile,
      assetId: dto.assetId,
      filters: initialFilter,
    });
    const { candidates, fallback } = searchResult;
    const candidateSnapshotId = createId('cand_snap');

    await this.prisma.querySession.create({
      data: {
        id: sessionId,
        assetId: asset.id,
        userId: options.userId ?? null,
        status: fallback ? 'degraded_ready' : 'ready',
        stage: 'candidate_ready',
        entrySource: dto.entrySource ?? 'android_app',
        categoryHint: category,
        degraded: fallback !== null,
        currentTurnIndex: 0,
        profileSnapshot: {
          create: {
            id: createId('profile_snap'),
            category: profile.category,
            brand: profile.brand,
            size: profile.size,
            color: profile.color,
            keywordsJson: toJsonArrayString(profile.keywords),
            styleTagsJson: toJsonArrayString(profile.styleTags),
            sceneTagsJson: toJsonArrayString(profile.sceneTags),
            confidence: profile.confidence,
            rawJson: toJsonString({
              ...profile.raw,
              modelLine: profile.modelLine ?? null,
              colorFamily: profile.colorFamily ?? null,
              colorway: profile.colorway ?? null,
              shoeType: profile.shoeType ?? null,
            }),
          },
        },
        filterSnapshots: {
          create: {
            id: createId('filter_snap'),
            turnIndex: 0,
            stockOnly: false,
            sortRule: 'price_asc',
            platform:
              this.toStringArray(initialFilter.platformsInclude).length === 1
                ? this.toStringArray(initialFilter.platformsInclude)[0]
                : null,
            rawJson: toJsonString(initialFilter),
          },
        },
        candidateSnapshots: {
          create: {
            id: candidateSnapshotId,
            turnIndex: 0,
            degraded: fallback !== null,
            appliedFilterJson: toJsonString({
              ...initialFilter,
              fallbackReason: fallback?.reason ?? null,
            }),
            items: {
              create: candidates.map((item) => ({
                id: createId('item'),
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
              })),
            },
          },
        },
        fallbackSnapshots: fallback
          ? {
              create: {
                id: createId('fallback_snap'),
                reason: fallback.reason,
                payloadJson: toJsonString(fallback),
              },
            }
          : undefined,
      },
    });

    return this.getSession(sessionId);
  }

  async getSession(sessionId: string) {
    const session = await this.prisma.querySession.findUnique({
      where: { id: sessionId },
      include: {
        profileSnapshot: true,
        filterSnapshots: { orderBy: { createdAt: 'desc' }, take: 1 },
        candidateSnapshots: { orderBy: { createdAt: 'desc' }, take: 1, include: { items: true } },
      },
    });
    if (!session) throw new NotFoundException('SESSION_NOT_FOUND');

    const profile = session.profileSnapshot;
    const profileRaw = profile ? fromJson<Record<string, unknown>>(profile.rawJson, {}) : {};
    const activeFilter = session.filterSnapshots[0] ?? null;
    const activeFilterRaw = activeFilter ? fromJson<Record<string, unknown>>(activeFilter.rawJson, {}) : {};
    const candidateSnapshot = session.candidateSnapshots[0] ?? null;

    return {
      session: {
        sessionId: session.id,
        status: session.status,
        stage: session.stage,
        currentTurnIndex: session.currentTurnIndex,
        entrySource: session.entrySource,
        userId: session.userId,
        startedAt: session.startedAt.toISOString(),
        lastActiveAt: session.lastActiveAt.toISOString(),
        degraded: session.degraded,
      },
      productProfile: profile
        ? {
            category: profile.category,
            brand: profile.brand,
            modelLine: typeof profileRaw.modelLine === 'string' ? profileRaw.modelLine : null,
            colorFamily: typeof profileRaw.colorFamily === 'string' ? profileRaw.colorFamily : null,
            colorway: typeof profileRaw.colorway === 'string' ? profileRaw.colorway : null,
            shoeType: typeof profileRaw.shoeType === 'string' ? profileRaw.shoeType : null,
            size: profile.size,
            color: profile.color,
            styleTags: fromJson<string[]>(profile.styleTagsJson, []),
            sceneTags: fromJson<string[]>(profile.sceneTagsJson, []),
            keywords: fromJson<string[]>(profile.keywordsJson, []),
            confidence: profile.confidence,
          }
        : null,
      activeFilter: activeFilter
        ? {
            priceMin: activeFilter.priceMin,
            priceMax: activeFilter.priceMax,
            platformsInclude: this.toStringArray(activeFilterRaw.platformsInclude),
            platformsExclude: this.toStringArray(activeFilterRaw.platformsExclude),
            excludedProductIds: this.toStringArray(activeFilterRaw.excludedProductIds),
            excludedCandidateItemIds: this.toStringArray(activeFilterRaw.excludedCandidateItemIds),
            timeConstraintDays: activeFilter.timeConstraintDays,
            urgentDeliveryPreferred: activeFilter.urgentDeliveryPreferred,
            stockOnly: activeFilter.stockOnly,
            shopType: activeFilter.shopType,
            color: activeFilter.color,
            brand: activeFilter.brand,
            platform: activeFilter.platform,
            sortRule: activeFilter.sortRule,
            raw: activeFilterRaw,
          }
        : null,
      candidateSummary: candidateSnapshot
        ? {
            candidateSnapshotId: candidateSnapshot.id,
            candidateCount: candidateSnapshot.items.length,
          }
        : null,
    };
  }

  private validateCreateSessionDto(dto: CreateSessionDto) {
    if (!dto || typeof dto !== 'object') {
      throw new BadRequestException('SESSION_BODY_REQUIRED');
    }

    if (!dto.assetId) {
      throw new BadRequestException('ASSET_ID_REQUIRED');
    }

    if (dto.categoryHint && dto.categoryHint !== 'shoe') {
      throw new BadRequestException('ONLY_SHOE_CATEGORY_SUPPORTED_IN_MVP');
    }
  }

  private async searchShoesWithFallback(input: {
    keywords: string[];
    filters?: Record<string, unknown>;
    profile?: ProductProfileResult;
    assetId?: string;
  }): Promise<SearchResult> {
    try {
      const candidates = await this.searchProvider.searchShoes(input);
      if (candidates.length > 0) {
        return { candidates, fallback: null };
      }

      const fallback = this.fallbackService.buildFallbackReason('NO_CANDIDATES_AFTER_FILTER');
      return {
        candidates: this.fallbackService.getStableCandidateSeeds(fallback.reason),
        fallback,
      };
    } catch {
      const fallback = this.fallbackService.buildFallbackReason('SEARCH_PROVIDER_UNAVAILABLE');
      return {
        candidates: this.fallbackService.getStableCandidateSeeds(fallback.reason),
        fallback,
      };
    }
  }

  private toStringArray(value: unknown) {
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  }
}
