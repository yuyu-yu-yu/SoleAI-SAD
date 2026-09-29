import {
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { createId } from '../../../common/utils/id';
import { toJsonArrayString, toJsonString } from '../../../common/utils/json';
import { ProductProfileResult } from '../../../adapters/model/model-adapter.interface';
import {
  CandidateSeed,
  SEARCH_PROVIDER,
  SearchProvider,
} from '../../../adapters/search-provider/search-provider.interface';
import { FallbackService } from '../../fallback/application/fallback.service';
import { CandidatesService } from '../../candidates/application/candidates.service';
import {
  CANDIDATE_ITEM_ADAPTER,
  CandidateItemAdapter,
} from '../../candidates/application/candidate-item-adapter.interface';
import {
  CANDIDATE_SEARCH_CONTEXT_ADAPTER,
  CandidateSearchContextAdapter,
} from '../../candidates/application/candidate-search-context-adapter.interface';
import { UserMemoryContextService } from '../../user-memory/application/user-memory-context.service';
import { CreateSessionDto } from '../dto/create-session.dto';
import { UpdateSubjectSelectionDto } from '../dto/subject-selection.dto';
import { QueryImagePreprocessService } from './query-image-preprocess.service';
import {
  SESSION_PRODUCT_PROFILE_ADAPTER,
  SessionProductProfileAdapter,
} from './session-product-profile-adapter.interface';
import {
  SESSION_VIEW_ADAPTER,
  SessionViewAdapter,
} from './session-view-adapter.interface';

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
    @Inject(SESSION_PRODUCT_PROFILE_ADAPTER)
    private readonly productProfileAdapter: SessionProductProfileAdapter,
    @Inject(SESSION_VIEW_ADAPTER)
    private readonly sessionViewAdapter: SessionViewAdapter,
    @Inject(SEARCH_PROVIDER)
    private readonly searchProvider: SearchProvider,
    @Inject(CANDIDATE_ITEM_ADAPTER)
    private readonly candidateItemAdapter: CandidateItemAdapter,
    @Inject(CANDIDATE_SEARCH_CONTEXT_ADAPTER)
    private readonly candidateSearchContextAdapter: CandidateSearchContextAdapter,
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
    const category = dto.categoryHint ?? 'shoe';
    const profile = await this.productProfileAdapter.identifyProductProfile({
      assetId: dto.assetId,
      categoryHint: category,
    });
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
    return this.sessionViewAdapter.toSessionDetail(session);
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

    const profile = this.candidateSearchContextAdapter.toProfile(
      session.profileSnapshot,
    );
    const activeFilter = session.filterSnapshots[0] ?? null;
    const filterRaw = this.candidateSearchContextAdapter.toFilterRaw(activeFilter);
    const preprocess = await this.queryImagePreprocess.createUserSelection({
      sessionId,
      asset,
      box: dto.box,
      selectionSource: dto.selectionSource ?? 'user_adjusted',
      profile,
    });

    const searchResult = await this.searchShoesWithFallback({
      keywords: this.candidateSearchContextAdapter.toKeywords(
        session.profileSnapshot,
      ),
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
          create: input.candidates.map((item, index) =>
            this.candidateItemAdapter.toCandidateItemData({
              item,
              rank: index + 1,
              pageIndex: 0,
            }),
          ),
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

  private toString(value: unknown) {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
  }
}
