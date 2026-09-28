import {
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { createId } from '../../../common/utils/id';
import { toJsonArrayString, toJsonString, fromJson } from '../../../common/utils/json';
import { MODEL_ADAPTER, ModelAdapter, ProductProfileResult } from '../../../adapters/model/model-adapter.interface';
import {
  CandidateSeed,
  SEARCH_PROVIDER,
  SearchProvider,
} from '../../../adapters/search-provider/search-provider.interface';
import { FallbackService } from '../../fallback/application/fallback.service';
import { CandidatesService } from '../../candidates/application/candidates.service';
import { UserMemoryContextService } from '../../user-memory/application/user-memory-context.service';
import { CreateSessionDto } from '../dto/create-session.dto';
import { UpdateSubjectSelectionDto } from '../dto/subject-selection.dto';
import { QueryImagePreprocessService } from './query-image-preprocess.service';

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
    @Inject(MODEL_ADAPTER)
    private readonly model: ModelAdapter,
    @Inject(SEARCH_PROVIDER)
    private readonly searchProvider: SearchProvider,
    private readonly fallbackService: FallbackService,
    private readonly candidatesService: CandidatesService,
    private readonly userMemoryContext: UserMemoryContextService,
    private readonly queryImagePreprocess: QueryImagePreprocessService,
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

    await this.prisma.querySession.create({
      data: {
        id: sessionId,
        assetId: asset.id,
        userId: options.userId ?? null,
        status: 'processing',
        stage: 'profile_ready',
        entrySource: dto.entrySource ?? 'android_app',
        categoryHint: category,
        degraded: false,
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
      },
    });

    const preprocess = await this.queryImagePreprocess.createInitial({
      sessionId,
      asset,
      profile,
    });
    const searchResult = preprocess.queryEmbedding
      ? await this.searchShoesWithFallback({
          keywords: profile.keywords,
          profile,
          assetId: dto.assetId,
          queryEmbedding: preprocess.queryEmbedding,
          queryImageUrl: preprocess.queryImageUrl,
          filters: initialFilter,
        })
      : {
          candidates: [],
          fallback: this.fallbackService.buildFallbackReason('SUBJECT_SELECTION_REQUIRED'),
        };
    const candidateSnapshotId = await this.writeCandidateSnapshot({
      sessionId,
      turnIndex: 0,
      candidates: searchResult.candidates,
      fallback: searchResult.fallback,
      appliedFilter: initialFilter,
    });
    await this.candidatesService.createPaginationCursorForSnapshot({
      sessionId,
      candidateSnapshotId,
      preprocessSnapshotId: preprocess.snapshot.id,
      filter: initialFilter,
      offset: searchResult.candidates.length,
      sortRule: this.toString(initialFilter.sortRule),
    });
    await this.prisma.querySession.update({
      where: { id: sessionId },
      data: {
        status: searchResult.fallback ? 'degraded_ready' : 'ready',
        stage: searchResult.fallback?.reason === 'SUBJECT_SELECTION_REQUIRED'
          ? 'subject_selection_required'
          : 'candidate_ready',
        degraded: searchResult.fallback !== null,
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
        queryImagePreprocessSnapshots: { orderBy: { createdAt: 'desc' }, take: 1 },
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
            raw: profileRaw,
          }
        : null,
      queryImagePreprocess: session.queryImagePreprocessSnapshots[0]
        ? this.queryImagePreprocess.formatSnapshot(session.queryImagePreprocessSnapshots[0])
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

  async updateSubjectSelection(sessionId: string, dto: UpdateSubjectSelectionDto) {
    if (!dto || typeof dto !== 'object') {
      throw new BadRequestException('SUBJECT_SELECTION_BODY_REQUIRED');
    }
    if (!dto.box) {
      throw new BadRequestException('SUBJECT_SELECTION_BOX_REQUIRED');
    }

    const session = await this.prisma.querySession.findUnique({
      where: { id: sessionId },
      include: {
        profileSnapshot: true,
        filterSnapshots: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
    });
    if (!session) throw new NotFoundException('SESSION_NOT_FOUND');

    const assetId = dto.assetId ?? session.assetId;
    const asset = await this.prisma.imageAsset.findUnique({ where: { id: assetId } });
    if (!asset) throw new NotFoundException('IMAGE_ASSET_NOT_FOUND');

    const profile = session.profileSnapshot
      ? this.profileFromSnapshot(session.profileSnapshot)
      : null;
    const activeFilter = session.filterSnapshots[0] ?? null;
    const filterRaw = activeFilter
      ? fromJson<Record<string, unknown>>(activeFilter.rawJson, {})
      : { sortRule: 'price_asc', stockOnly: false };
    const preprocess = await this.queryImagePreprocess.createUserSelection({
      sessionId,
      asset,
      box: dto.box,
      selectionSource: dto.selectionSource ?? 'user_adjusted',
      profile,
    });

    const searchResult = await this.searchShoesWithFallback({
      keywords: profile?.keywords ?? ['shoe'],
      profile: profile ?? undefined,
      assetId: asset.id,
      queryEmbedding: preprocess.queryEmbedding,
      queryImageUrl: preprocess.queryImageUrl,
      filters: filterRaw,
    });
    const candidateSnapshotId = await this.writeCandidateSnapshot({
      sessionId,
      turnIndex: session.currentTurnIndex,
      candidates: searchResult.candidates,
      fallback: searchResult.fallback,
      appliedFilter: filterRaw,
      extraAppliedFilter: {
        subjectSelectionSnapshotId: preprocess.snapshot.id,
      },
    });
    await this.candidatesService.createPaginationCursorForSnapshot({
      sessionId,
      candidateSnapshotId,
      preprocessSnapshotId: preprocess.snapshot.id,
      filter: filterRaw,
      offset: searchResult.candidates.length,
      sortRule: this.toString(filterRaw.sortRule),
    });
    await this.prisma.querySession.update({
      where: { id: sessionId },
      data: {
        status: searchResult.fallback ? 'degraded_ready' : 'ready',
        stage: 'candidate_ready',
        degraded: searchResult.fallback !== null,
      },
    });

    return {
      ...(await this.getSession(sessionId)),
      subjectSelection: {
        preprocessSnapshotId: preprocess.snapshot.id,
        candidateSnapshotId,
      },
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
    queryEmbedding?: number[];
    queryImageUrl?: string | null;
  }): Promise<SearchResult> {
    try {
      const candidates = await this.searchProvider.searchShoes(input);
      if (candidates.length > 0) {
        return { candidates, fallback: null };
      }

      const fallback = this.fallbackService.buildFallbackReason('NO_CANDIDATES_AFTER_FILTER');
      return {
        candidates: [],
        fallback,
      };
    } catch (error) {
      if (error instanceof Error) throw error;
      throw new InternalServerErrorException('SEARCH_PROVIDER_UNAVAILABLE');
    }
  }

  private toStringArray(value: unknown) {
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  }

  private async writeCandidateSnapshot(input: {
    sessionId: string;
    turnIndex: number;
    candidates: CandidateSeed[];
    fallback: SearchResult['fallback'];
    appliedFilter: Record<string, unknown>;
    extraAppliedFilter?: Record<string, unknown>;
  }) {
    const candidateSnapshotId = createId('cand_snap');
    await this.prisma.candidateSnapshot.create({
      data: {
        id: candidateSnapshotId,
        sessionId: input.sessionId,
        turnIndex: input.turnIndex,
        degraded: input.fallback !== null,
        appliedFilterJson: toJsonString({
          ...input.appliedFilter,
          ...(input.extraAppliedFilter ?? {}),
          fallbackReason: input.fallback?.reason ?? null,
        }),
        items: {
          create: input.candidates.map((item, index) => ({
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
            rank: index + 1,
            pageIndex: 0,
            productPoolKey: item.productPoolKey ?? this.extractProductPoolKeyFromRawPayload(item.rawPayload),
          })),
        },
      },
    });
    if (input.fallback) {
      await this.prisma.fallbackSnapshot.create({
        data: {
          id: createId('fallback_snap'),
          sessionId: input.sessionId,
          reason: input.fallback.reason,
          payloadJson: toJsonString(input.fallback),
        },
      });
    }
    return candidateSnapshotId;
  }

  private profileFromSnapshot(snapshot: {
    category: string;
    brand: string | null;
    size: string | null;
    color: string | null;
    keywordsJson: string;
    styleTagsJson: string;
    sceneTagsJson: string;
    confidence: number | null;
    rawJson: string;
  }): ProductProfileResult {
    const raw = fromJson<Record<string, unknown>>(snapshot.rawJson, {});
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

  private extractProductPoolKeyFromRawPayload(rawPayload: Record<string, unknown>) {
    const source = this.asRecord(rawPayload.productPoolSource);
    const productId = this.toString(source.productId);
    if (!productId) return null;
    const styleId = this.toString(source.styleId);
    return `${productId}:${styleId ?? 'product'}`;
  }

  private asRecord(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  }

  private toString(value: unknown) {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
  }
}
