import {
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { createId } from '../../../common/utils/id';
import { fromJson, toJsonArrayString, toJsonString } from '../../../common/utils/json';
import {
  MODEL_ADAPTER,
  ModelAdapter,
  ProductProfileResult,
} from '../../../adapters/model/model-adapter.interface';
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
import {
  UserMemoryContext,
  UserMemoryContextService,
} from '../../user-memory/application/user-memory-context.service';
import { PromptRegistryService } from '../../prompt-assets/application/prompt-registry.service';
import { ProfileSchemaRegistryService } from '../../prompt-assets/application/profile-schema-registry.service';
import {
  SEARCH_QUERY_EMBEDDING_ADAPTER,
  SearchQueryEmbeddingAdapter,
} from '../../product-pool/application/search-query-embedding-adapter.interface';
import { CreateSessionDto } from '../dto/create-session.dto';
import { CreateTextSessionDto } from '../dto/create-text-session.dto';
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
import {
  normalizeProductCategory,
  productCategoryKeywords,
} from '../../../common/catalog/product-categories';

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
    @Inject(SEARCH_QUERY_EMBEDDING_ADAPTER)
    private readonly searchQueryEmbeddingAdapter: SearchQueryEmbeddingAdapter,
    private readonly fallbackService: FallbackService,
    private readonly candidatesService: CandidatesService,
    private readonly userMemoryContext: UserMemoryContextService,
    private readonly queryImagePreprocess: QueryImagePreprocessService,
    private readonly promptRegistry: PromptRegistryService,
    private readonly profileSchemaRegistry: ProfileSchemaRegistryService,
    @Inject(MODEL_ADAPTER)
    private readonly modelAdapter: ModelAdapter,
  ) {}

  async createSession(dto: CreateSessionDto, options: CreateSessionOptions = {}) {
    this.validateCreateSessionDto(dto);

    const asset = await this.prisma.imageAsset.findUnique({ where: { id: dto.assetId } });
    if (!asset) throw new NotFoundException('IMAGE_ASSET_NOT_FOUND');

    const sessionId = createId('sess');
    const category = normalizeProductCategory(dto.categoryHint ?? 'shoe');
    const initialSubjectSelection = dto.initialSubjectSelection?.box;

    if (!initialSubjectSelection) {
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

    const userMemoryFilter = options.userId
      ? await this.userMemoryContext.getDefaultFilter(options.userId, category)
      : {};
    const initialFilter: Record<string, unknown> = {
      sortRule: 'price_asc',
      stockOnly: false,
      ...userMemoryFilter,
    };
    const pendingProfile = this.buildPendingImageProfile(category);

    await this.prisma.querySession.create({
      data: {
        id: sessionId,
        assetId: asset.id,
        userId: options.userId ?? null,
        status: 'processing',
        stage: 'preprocessing',
        entrySource: dto.entrySource ?? 'android_app',
        categoryHint: category,
        degraded: false,
        currentTurnIndex: 0,
        profileSnapshot: {
          create: {
            id: createId('profile_snap'),
            category: pendingProfile.category,
            brand: pendingProfile.brand,
            size: pendingProfile.size,
            color: pendingProfile.color,
            keywordsJson: toJsonArrayString(pendingProfile.keywords),
            styleTagsJson: toJsonArrayString(pendingProfile.styleTags),
            sceneTagsJson: toJsonArrayString(pendingProfile.sceneTags),
            confidence: pendingProfile.confidence,
            rawJson: toJsonString({
              ...pendingProfile.raw,
              modelLine: pendingProfile.modelLine ?? null,
              colorFamily: pendingProfile.colorFamily ?? null,
              colorway: pendingProfile.colorway ?? null,
              shoeType: pendingProfile.shoeType ?? null,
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

    let detailedProfileStarted = false;
    let categoryPromise: Promise<string> | null = null;
    const startCropDrivenJobs = (queryImageUrl: string) => {
      if (detailedProfileStarted) return;
      detailedProfileStarted = true;
      categoryPromise = this.classifyCategoryForAnn({
        imageUrl: queryImageUrl,
        categoryHint: category,
      });
      void this.runDetailedProfileJob({
        sessionId,
        assetId: asset.id,
        categoryHint: category,
        queryImageUrl,
      });
    };

    const preprocess = await this.queryImagePreprocess.createUserSelection({
      sessionId,
      asset,
      box: initialSubjectSelection,
      selectionSource:
        dto.initialSubjectSelection?.selectionSource ?? 'user_initial',
      profile: null,
      onCropReady: (event) => startCropDrivenJobs(event.queryImageUrl),
    });
    if (!detailedProfileStarted && preprocess.queryImageUrl) {
      startCropDrivenJobs(preprocess.queryImageUrl);
    }

    const annCategory = await this.awaitCategoryOrFallback(
      categoryPromise,
      category,
    );
    const fastProfile = this.buildPendingImageProfile(annCategory);
    const fastFilter: Record<string, unknown> = {
      ...initialFilter,
      categoryScope: annCategory,
    };
    const searchResult = preprocess.queryEmbedding
      ? await this.searchFastAnnShoesWithFallback({
          keywords: fastProfile.keywords,
          profile: fastProfile,
          assetId: dto.assetId,
          queryEmbedding: preprocess.queryEmbedding,
          queryImageUrl: preprocess.queryImageUrl,
          filters: fastFilter,
          category: annCategory,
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
      appliedFilter: fastFilter,
      extraAppliedFilter: {
        searchMode: 'fast_ann',
        detailedProfileStatus: detailedProfileStarted ? 'running' : 'not_started',
        subjectSelectionSnapshotId: preprocess.snapshot.id,
      },
    });
    await this.candidatesService.createPaginationCursorForSnapshot({
      sessionId,
      candidateSnapshotId,
      preprocessSnapshotId: preprocess.snapshot.id,
      filter: fastFilter,
      offset: searchResult.candidates.length,
      sortRule: this.toString(fastFilter.sortRule),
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

    return {
      ...(await this.getSession(sessionId)),
      imageSearch: {
        searchMode: 'fast_ann',
        categoryScope: annCategory,
        detailedProfileStatus: detailedProfileStarted ? 'running' : 'not_started',
        candidateSnapshotId,
      },
    };
  }

  async createTextSession(dto: CreateTextSessionDto, options: CreateSessionOptions = {}) {
    this.validateCreateTextSessionDto(dto);

    const sessionId = createId('sess');
    const assetId = createId('asset');
    const assetGroupId = createId('asset_group');
    const message = dto.message.trim();
    const category = normalizeProductCategory(dto.categoryHint ?? message);
    const keywords = this.normalizeKeywords(dto.keywords, message);
    const userMemoryContext = options.userId
      ? await this.userMemoryContext.getContext(options.userId, category)
      : null;
    const profile = this.buildTextProfile(
      message,
      keywords,
      userMemoryContext?.derived ?? null,
      category,
    );
    if (!this.shouldStartProductSearch(message)) {
      return this.createConversationOnlyTextSession({
        dto,
        options,
        sessionId,
        assetId,
        assetGroupId,
        category,
        message,
        keywords,
        profile,
      });
    }
    const userMemoryFilter = userMemoryContext
      ? this.buildDefaultFilterFromMemory(userMemoryContext.derived)
      : {};
    const initialFilter = this.buildInitialTextFilter(
      message,
      userMemoryFilter,
      dto.filters,
    );
    initialFilter.categoryScope ??= category;
    const queryEmbedding = await this.searchQueryEmbeddingAdapter.buildQueryEmbedding({
      keywords,
      profile,
      queryImageUrl: null,
    });
    const searchResult = await this.searchShoesWithFallback({
      keywords,
      profile,
      queryEmbedding,
      filters: initialFilter,
    });

    await this.prisma.imageAsset.create({
      data: {
        id: assetId,
        assetGroupId,
        variantType: 'demo_asset',
        isPrimaryRecognitionAsset: false,
        sourceType: 'text_query',
        bucketGroup: 'text-query',
        objectKey: `sessions/${sessionId}/text-query.json`,
        uploadStatus: 'registered',
      },
    });
    await this.prisma.querySession.create({
      data: {
        id: sessionId,
        assetId,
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
            priceMin: this.toString(initialFilter.priceMin),
            priceMax: this.toString(initialFilter.priceMax),
            stockOnly: initialFilter.stockOnly === true,
            platform:
              this.toStringArray(initialFilter.platformsInclude).length === 1
                ? this.toStringArray(initialFilter.platformsInclude)[0]
                : this.toString(initialFilter.platform),
            sortRule: this.toString(initialFilter.sortRule) ?? 'price_asc',
            rawJson: toJsonString(initialFilter),
          },
        },
        conversationMessages: {
          create: [
            {
              id: createId('conv_msg'),
              turnIndex: 0,
              role: 'user',
              content: message,
              metadataJson: toJsonString({ source: 'text_session_api' }),
            },
            {
              id: createId('conv_msg'),
              turnIndex: 0,
              role: 'assistant',
              content:
                searchResult.candidates.length > 0
                  ? `已根据你的描述找到 ${searchResult.candidates.length} 个候选商品。`
                  : '我已记录你的需求，但当前筛选条件下暂时没有找到候选商品。',
              metadataJson: toJsonString({
                source: 'text_session_api',
                fallbackReason: searchResult.fallback?.reason ?? null,
              }),
            },
          ],
        },
      },
    });

    const preprocessSnapshot = await this.prisma.queryImagePreprocessSnapshot.create({
      data: {
        id: createId('query_pre'),
        sessionId,
        assetId,
        selectedBoxJson: '{}',
        detectedBoxesJson: '[]',
        selectionSource: 'text_query',
        status: 'ready',
        embeddingProvider: 'search_query_adapter',
        embeddingModel: 'text_query',
        embeddingDimension: queryEmbedding.length,
        embeddingVectorHash: this.hashVector(queryEmbedding),
        embeddingVectorJson: toJsonString(queryEmbedding),
        cropImageRefJson: '{}',
        rawJson: toJsonString({
          source: 'text_query',
          message,
          keywords,
        }),
      },
    });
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
      preprocessSnapshotId: preprocessSnapshot.id,
      filter: initialFilter,
      offset: searchResult.candidates.length,
      sortRule: this.toString(initialFilter.sortRule),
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
      textQuery: {
        message,
        keywords,
        candidateSnapshotId,
        intent: 'initial_product_search',
        stateChangingTurn: true,
      },
    };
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

  async refineCandidates(sessionId: string) {
    const session = await this.prisma.querySession.findUnique({
      where: { id: sessionId },
      include: {
        profileSnapshot: true,
        filterSnapshots: { orderBy: { createdAt: 'desc' }, take: 1 },
        queryImagePreprocessSnapshots: { orderBy: { createdAt: 'desc' }, take: 1 },
        candidateSnapshots: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
    });
    if (!session) throw new NotFoundException('SESSION_NOT_FOUND');

    const preprocess = session.queryImagePreprocessSnapshots[0] ?? null;
    if (!preprocess || preprocess.status !== 'ready') {
      throw new BadRequestException('QUERY_IMAGE_PREPROCESS_NOT_READY');
    }

    const detailedProfileStatus = this.detailedProfileStatus(
      session.profileSnapshot,
    );
    if (detailedProfileStatus !== 'ready') {
      return {
        ...(await this.getSession(sessionId)),
        refine: {
          status: detailedProfileStatus === 'failed' ? 'tag_failed' : 'tag_pending',
          detailedProfileStatus,
          candidateSnapshotId: session.candidateSnapshots[0]?.id ?? null,
        },
      };
    }

    const queryEmbedding =
      this.candidateSearchContextAdapter.toQueryEmbedding(preprocess);
    if (queryEmbedding.length === 0) {
      throw new BadRequestException('QUERY_EMBEDDING_VECTOR_NOT_AVAILABLE');
    }

    const profile = this.candidateSearchContextAdapter.toProfile(
      session.profileSnapshot,
    );
    if (!profile) {
      throw new BadRequestException('DETAILED_PROFILE_NOT_READY');
    }

    const activeFilter = session.filterSnapshots[0] ?? null;
    const filterRaw = this.candidateSearchContextAdapter.toFilterRaw(activeFilter);
    const queryImageUrl = await this.queryImagePreprocess.getCropImageUrl(preprocess);
    const searchResult = await this.searchShoesWithFallback({
      keywords: this.candidateSearchContextAdapter.toKeywords(
        session.profileSnapshot,
      ),
      profile,
      assetId: session.assetId,
      queryEmbedding,
      queryImageUrl,
      filters: filterRaw,
    });
    const sourceCandidateSnapshotId = session.candidateSnapshots[0]?.id ?? null;
    const candidateSnapshotId = await this.writeCandidateSnapshot({
      sessionId,
      turnIndex: session.currentTurnIndex,
      candidates: searchResult.candidates,
      fallback: searchResult.fallback,
      appliedFilter: filterRaw,
      extraAppliedFilter: {
        searchMode: 'refined_fusion',
        sourceCandidateSnapshotId,
        subjectSelectionSnapshotId: preprocess.id,
        detailedProfileStatus: 'ready',
      },
    });
    await this.candidatesService.createPaginationCursorForSnapshot({
      sessionId,
      candidateSnapshotId,
      preprocessSnapshotId: preprocess.id,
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
      refine: {
        status: searchResult.fallback ? 'degraded_ready' : 'ready',
        searchMode: 'refined_fusion',
        candidateSnapshotId,
      },
    };
  }

  private async createConversationOnlyTextSession(input: {
    dto: CreateTextSessionDto;
    options: CreateSessionOptions;
    sessionId: string;
    assetId: string;
    assetGroupId: string;
    category: string;
    message: string;
    keywords: string[];
    profile: ProductProfileResult;
  }) {
    const initialFilter: Record<string, unknown> = {
      sortRule: 'price_asc',
      stockOnly: false,
    };
    const assistantMessage = await this.buildInitialConversationAssistantMessage({
      message: input.message,
      profile: input.profile,
      userId: input.options.userId ?? null,
      category: input.category,
    });

    await this.prisma.imageAsset.create({
      data: {
        id: input.assetId,
        assetGroupId: input.assetGroupId,
        variantType: 'demo_asset',
        isPrimaryRecognitionAsset: false,
        sourceType: 'text_query',
        bucketGroup: 'text-query',
        objectKey: `sessions/${input.sessionId}/text-chat.json`,
        uploadStatus: 'registered',
      },
    });
    await this.prisma.querySession.create({
      data: {
        id: input.sessionId,
        assetId: input.assetId,
        userId: input.options.userId ?? null,
        status: 'ready',
        stage: 'conversation_ready',
        entrySource: input.dto.entrySource ?? 'android_app',
        categoryHint: input.category,
        degraded: false,
        currentTurnIndex: 0,
        profileSnapshot: {
          create: {
            id: createId('profile_snap'),
            category: input.profile.category,
            brand: input.profile.brand,
            size: input.profile.size,
            color: input.profile.color,
            keywordsJson: toJsonArrayString(input.profile.keywords),
            styleTagsJson: toJsonArrayString(input.profile.styleTags),
            sceneTagsJson: toJsonArrayString(input.profile.sceneTags),
            confidence: input.profile.confidence,
            rawJson: toJsonString({
              ...input.profile.raw,
              modelLine: input.profile.modelLine ?? null,
              colorFamily: input.profile.colorFamily ?? null,
              colorway: input.profile.colorway ?? null,
              shoeType: input.profile.shoeType ?? null,
              initialConversationOnly: true,
            }),
          },
        },
        filterSnapshots: {
          create: {
            id: createId('filter_snap'),
            turnIndex: 0,
            stockOnly: false,
            sortRule: 'price_asc',
            rawJson: toJsonString(initialFilter),
          },
        },
        conversationMessages: {
          create: [
            {
              id: createId('conv_msg'),
              turnIndex: 0,
              role: 'user',
              content: input.message,
              metadataJson: toJsonString({ source: 'text_session_api' }),
            },
            {
              id: createId('conv_msg'),
              turnIndex: 0,
              role: 'assistant',
              content: assistantMessage,
              metadataJson: toJsonString({
                source: 'text_session_api',
                intent: 'general_chat',
                stateChangingTurn: false,
              }),
            },
          ],
        },
      },
    });

    const candidateSnapshotId = await this.writeCandidateSnapshot({
      sessionId: input.sessionId,
      turnIndex: 0,
      candidates: [],
      fallback: null,
      appliedFilter: initialFilter,
      extraAppliedFilter: {
        conversationIntent: 'general_chat',
        stateChangingTurn: false,
      },
    });

    return {
      ...(await this.getSession(input.sessionId)),
      assistantMessage,
      intent: 'general_chat',
      textQuery: {
        message: input.message,
        keywords: input.keywords,
        candidateSnapshotId,
        stateChangingTurn: false,
      },
    };
  }

  private buildPendingImageProfile(category: string): ProductProfileResult {
    const normalizedCategory = normalizeProductCategory(category);
    return {
      category: normalizedCategory,
      brand: null,
      modelLine: null,
      colorFamily: null,
      colorway: null,
      shoeType: null,
      size: null,
      color: null,
      styleTags: [],
      sceneTags: [],
      keywords: productCategoryKeywords(normalizedCategory),
      confidence: 0,
      raw: {
        source: 'fast_image_session_placeholder',
        detailedProfileStatus: 'pending',
      },
    };
  }

  private async classifyCategoryForAnn(input: {
    imageUrl: string;
    categoryHint: string;
  }) {
    try {
      const category = await this.withTimeout(
        this.productProfileAdapter.classifyProductCategory({
          imageUrl: input.imageUrl,
          categoryHint: input.categoryHint,
        }),
        this.categoryRecognitionTimeoutMs(),
      );
      return this.normalizeSupportedCategory(
        category.category,
        input.categoryHint,
      );
    } catch {
      return this.normalizeSupportedCategory(input.categoryHint, 'shoe');
    }
  }

  private async awaitCategoryOrFallback(
    categoryPromise: Promise<string> | null,
    categoryHint: string,
  ) {
    if (!categoryPromise) {
      return this.normalizeSupportedCategory(categoryHint, 'shoe');
    }
    try {
      return await this.withTimeout(
        categoryPromise,
        this.categoryRecognitionTimeoutMs(),
      );
    } catch {
      return this.normalizeSupportedCategory(categoryHint, 'shoe');
    }
  }

  private async runDetailedProfileJob(input: {
    sessionId: string;
    assetId: string;
    categoryHint: string;
    queryImageUrl: string;
  }) {
    try {
      await this.markDetailedProfileStatus(input.sessionId, 'running', {
        sourceImage: 'query_crop',
        categoryHint: input.categoryHint,
      });
      const profile = await this.productProfileAdapter.identifyProductProfile({
        assetId: input.assetId,
        categoryHint: input.categoryHint,
        imageUrl: input.queryImageUrl,
      });
      await this.writeDetailedProfileSnapshot(input.sessionId, profile, {
        detailedProfileStatus: 'ready',
        sourceImage: 'query_crop',
      });
    } catch (error) {
      try {
        await this.markDetailedProfileStatus(input.sessionId, 'failed', {
          error: error instanceof Error ? error.message : 'UNKNOWN_PROFILE_ERROR',
        });
      } catch {
        // The fast ANN result must remain usable even if the background status update fails.
      }
    }
  }

  private async writeDetailedProfileSnapshot(
    sessionId: string,
    profile: ProductProfileResult,
    rawPatch: Record<string, unknown>,
  ) {
    const data = {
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
        ...rawPatch,
        modelLine: profile.modelLine ?? null,
        colorFamily: profile.colorFamily ?? null,
        colorway: profile.colorway ?? null,
        shoeType: profile.shoeType ?? null,
        updatedAt: new Date().toISOString(),
      }),
    };
    await this.prisma.productProfileSnapshot.upsert({
      where: { sessionId },
      create: {
        id: createId('profile_snap'),
        sessionId,
        ...data,
      },
      update: data,
    });
  }

  private async markDetailedProfileStatus(
    sessionId: string,
    status: 'pending' | 'running' | 'ready' | 'failed',
    patch: Record<string, unknown> = {},
  ) {
    const snapshot = await this.prisma.productProfileSnapshot.findUnique({
      where: { sessionId },
    });
    const raw = snapshot
      ? fromJson<Record<string, unknown>>(snapshot.rawJson, {})
      : {};
    await this.prisma.productProfileSnapshot.upsert({
      where: { sessionId },
      create: {
        id: createId('profile_snap'),
        sessionId,
        category: normalizeProductCategory(
          patch.categoryHint ?? raw.categoryHint ?? raw.category,
          'shoe',
        ),
        brand: null,
        size: null,
        color: null,
        keywordsJson: toJsonArrayString(['shoe']),
        styleTagsJson: toJsonArrayString([]),
        sceneTagsJson: toJsonArrayString([]),
        confidence: 0,
        rawJson: toJsonString({
          source: 'fast_image_session_placeholder',
          ...patch,
          detailedProfileStatus: status,
          updatedAt: new Date().toISOString(),
        }),
      },
      update: {
        rawJson: toJsonString({
          ...raw,
          ...patch,
          detailedProfileStatus: status,
          updatedAt: new Date().toISOString(),
        }),
      },
    });
  }

  private detailedProfileStatus(
    snapshot: { rawJson: string } | null,
  ): 'pending' | 'running' | 'ready' | 'failed' {
    if (!snapshot) return 'pending';
    const raw = fromJson<Record<string, unknown>>(snapshot.rawJson, {});
    const status = this.toString(raw.detailedProfileStatus);
    if (status === 'pending' || status === 'running' || status === 'failed') {
      return status;
    }
    if (status === 'ready') return 'ready';
    return 'ready';
  }

  private normalizeSupportedCategory(category: unknown, fallback: string) {
    return normalizeProductCategory(category, fallback);
  }

  private categoryRecognitionTimeoutMs() {
    return 1500;
  }

  private validateCreateSessionDto(dto: CreateSessionDto) {
    if (!dto || typeof dto !== 'object') {
      throw new BadRequestException('SESSION_BODY_REQUIRED');
    }

    if (!dto.assetId) {
      throw new BadRequestException('ASSET_ID_REQUIRED');
    }

    if (dto.categoryHint) normalizeProductCategory(dto.categoryHint);
  }

  private validateCreateTextSessionDto(dto: CreateTextSessionDto) {
    if (!dto || typeof dto !== 'object') {
      throw new BadRequestException('TEXT_SESSION_BODY_REQUIRED');
    }
    if (!dto.message || typeof dto.message !== 'string' || dto.message.trim().length === 0) {
      throw new BadRequestException('TEXT_SESSION_MESSAGE_REQUIRED');
    }
    if (dto.categoryHint) normalizeProductCategory(dto.categoryHint);
  }

  private shouldStartProductSearch(message: string) {
    const normalized = message.trim();
    if (/^(你好|您好|嗨|哈喽|hello|hi|hey|谢谢|感谢|thanks|thank you|你是谁|你能做什么|在吗|辛苦了)[\s。！？!?]*$/i.test(normalized)) {
      return false;
    }
    return /鞋|运动|跑步|跑鞋|篮球鞋|板鞋|休闲鞋|小白鞋|相机|数码相机|单反|微单|耳机|耳麦|蓝牙耳机|智能手表|数码手表|电子手表|手表|手机|智能手机|电脑|笔记本|笔记本电脑|台式机|平板|平板电脑|键盘|机械键盘|鼠标|数码产品|电子产品|sneaker|shoe|shoes|camera|dslr|mirrorless|headphone|headphones|earphone|earbuds|headset|smartwatch|watch|phone|smartphone|iphone|computer|laptop|notebook|desktop|tablet|ipad|keyboard|mouse|nike|耐克|adidas|阿迪|puma|彪马|asics|亚瑟士|new balance|淘宝|天猫|京东|得物|拼多多|预算|价格|价位|有货|现货|旗舰店|官方店|找|搜索|买|推荐|\d{2,5}\s*(元|块|rmb|RMB|¥|以内|以下|以上)/i.test(
      normalized,
    );
  }

  private async buildInitialConversationAssistantMessage(input: {
    message: string;
    profile: ProductProfileResult;
    userId: string | null;
    category: string;
  }) {
    if (this.isSimpleGeneralChat(input.message)) {
      return this.buildLocalGeneralChatAssistantMessage(input.message);
    }
    try {
      const prompt = this.promptRegistry.getConversationPrompt(input.category);
      const outputSchema = this.promptRegistry.getFilterOutputSchema();
      const profileSchema = this.profileSchemaRegistry.getProfileSchema(input.category);
      const userMemoryContext = input.userId
        ? await this.userMemoryContext.getContext(input.userId, input.category)
        : null;
      const parsed = await this.modelAdapter.parseConversationTurn({
        sessionId: 'initial_text_session',
        turnIndex: 0,
        latestUserMessage: input.message,
        productProfile: input.profile,
        effectiveFilter: {},
        userMemoryContext: userMemoryContext as unknown as Record<string, unknown> | null,
        conversationSummary: null,
        recentMessages: [
          {
            turnIndex: 0,
            role: 'user',
            content: input.message,
            metadata: { source: 'text_session_api' },
            createdAt: new Date().toISOString(),
          },
        ],
        candidateSummary: [],
        prompt,
        outputSchema,
        profileSchema,
      });
      const assistantMessage = parsed.assistantMessage.trim();
      if (assistantMessage.length > 0) return assistantMessage;
    } catch {
      // Keep the first-chat endpoint usable when the chat model is unavailable.
    }
    return this.buildLocalGeneralChatAssistantMessage(input.message);
  }

  private isSimpleGeneralChat(message: string) {
    return /^(你好|您好|嗨|哈喽|hello|hi|hey|在吗|谢谢|感谢|thanks|thank you)([，,\s]*(你是谁|你能做什么|介绍一下|有什么用))?[\s。！？!?]*$/i.test(
      message.trim(),
    ) || /你是谁|你能做什么|你可以做什么|介绍一下自己/i.test(message);
  }

  private buildLocalGeneralChatAssistantMessage(message: string) {
    if (/你是谁|你能做什么/i.test(message)) {
      return '我是购物比价助手，可以帮你拍照找同款、比较候选商品、解释推荐原因，也可以按预算、平台和库存继续筛选。';
    }
    return '我在。你可以直接发商品图片或描述想买的商品，也可以问我当前候选里哪个更值得买。';
  }

  private normalizeKeywords(keywords: unknown, message: string) {
    const explicit = Array.isArray(keywords)
      ? keywords
          .filter((keyword): keyword is string => typeof keyword === 'string')
          .map((keyword) => keyword.trim())
          .filter((keyword) => keyword.length > 0)
      : [];
    const tokens = message
      .split(/[\s,，。；;、.!?？]+/u)
      .map((token) => token.trim())
      .filter((token) => token.length >= 2);
    const unique = Array.from(new Set([message, ...explicit, ...tokens]));
    return unique.slice(0, 12);
  }

  private buildTextProfile(
    message: string,
    keywords: string[],
    memory: UserMemoryContext['derived'] | null,
    categoryHint = 'shoe',
  ): ProductProfileResult {
    const lower = message.toLowerCase();
    const category = normalizeProductCategory(message, categoryHint);
    const colorFamily =
      /白|white/.test(lower)
        ? 'white'
        : /黑|black/.test(lower)
          ? 'black'
          : /蓝|blue/.test(lower)
            ? 'blue'
            : /棕|brown/.test(lower)
              ? 'brown'
              : null;
    const memoryBrand = memory?.favoriteBrands.length === 1 ? memory.favoriteBrands[0] : null;
    const memoryColor =
      memory?.preferredColors.length === 1 ? memory.preferredColors[0] : null;
    return {
      category,
      brand: this.extractBrand(message) ?? memoryBrand,
      modelLine: null,
      colorFamily: colorFamily ?? memoryColor,
      colorway: null,
      shoeType: category === 'shoe' && /跑鞋|running/.test(lower) ? 'running' : null,
      size: category === 'shoe' ? this.extractShoeSize(message) ?? memory?.shoeSize ?? null : null,
      color: colorFamily ?? memoryColor,
      styleTags: [],
      sceneTags: [],
      keywords: keywords.length > 0 ? keywords : productCategoryKeywords(category),
      confidence: 0.62,
      raw: {
        source: 'text_query',
        userMessage: message,
      },
    };
  }

  private buildDefaultFilterFromMemory(
    memory: UserMemoryContext['derived'],
  ): Record<string, unknown> {
    const filter: Record<string, unknown> = {
      platformsExclude: memory.excludedPlatforms.map((platform) =>
        this.normalizePlatform(platform),
      ),
    };
    const preferredPlatforms = memory.preferredPlatforms
      .map((platform) => this.normalizePlatform(platform))
      .filter((platform) => platform.length > 0);
    if (preferredPlatforms.length > 0) {
      filter.platformsInclude = [...new Set(preferredPlatforms)];
    }
    if (memory.favoriteBrands.length === 1) filter.brand = memory.favoriteBrands[0];
    if (memory.preferredColors.length === 1) filter.color = memory.preferredColors[0];
    if (memory.shoeSize) filter.size = memory.shoeSize;
    return filter;
  }

  private buildInitialTextFilter(
    message: string,
    userMemoryFilter: Record<string, unknown>,
    explicitFilter?: Record<string, unknown>,
  ): Record<string, unknown> {
    return {
      sortRule: 'price_asc',
      stockOnly: false,
      ...userMemoryFilter,
      ...this.filterFromText(message),
      ...(explicitFilter ?? {}),
    };
  }

  private filterFromText(message: string): Record<string, unknown> {
    const filter: Record<string, unknown> = {};
    const priceMax = this.extractPriceMax(message);
    if (priceMax) filter.priceMax = priceMax;
    if (/有货|现货|库存|in\s*stock|available/i.test(message)) filter.stockOnly = true;
    if (/最低|低价|便宜|最便宜|price\s*asc/i.test(message)) filter.sortRule = 'price_asc';
    const platforms = this.extractPlatforms(message);
    if (platforms.length > 0) filter.platformsInclude = platforms;
    return filter;
  }

  private extractPriceMax(message: string) {
    const explicitCurrency = /(?:预算|价格|价位|不超过|低于|少于|控制在|最多|最高)?\s*(\d{2,5})\s*(?:元|块|rmb|RMB|¥)/u.exec(message);
    if (explicitCurrency?.[1]) return explicitCurrency[1];

    const explicitBudget = /(?:预算|价格|价位|不超过|低于|少于|控制在|最多|最高)\D{0,8}(\d{2,5})/u.exec(message);
    if (explicitBudget?.[1]) return explicitBudget[1];

    const rangeLimit = /(\d{3,5})\s*(?:以内|以下|内)/u.exec(message);
    if (rangeLimit?.[1]) return rangeLimit[1];

    const englishBudget = /(?:under|below|less\s+than|up\s+to|max(?:imum)?|budget)\D{0,12}(\d{2,5})/i.exec(message);
    if (englishBudget?.[1]) return englishBudget[1];

    return null;
  }

  private extractPlatforms(message: string) {
    const platforms: string[] = [];
    const add = (platform: string) => {
      if (!platforms.includes(platform)) platforms.push(platform);
    };
    if (/淘宝|taobao/i.test(message)) add('taobao');
    if (/天猫|tmall/i.test(message)) add('tmall');
    if (/京东|jd/i.test(message)) add('jd');
    if (/得物|dewu/i.test(message)) add('dewu');
    if (/拼多多|pdd/i.test(message)) add('pdd');
    if (/抖音|douyin/i.test(message)) add('douyin');
    return platforms;
  }

  private extractBrand(message: string) {
    const brandMap: Array<[RegExp, string]> = [
      [/耐克|nike/i, 'Nike'],
      [/阿迪|adidas/i, 'Adidas'],
      [/彪马|puma/i, 'Puma'],
      [/亚瑟士|asics/i, 'ASICS'],
      [/新百伦|new balance/i, 'New Balance'],
    ];
    return brandMap.find(([pattern]) => pattern.test(message))?.[1] ?? null;
  }

  private extractShoeSize(message: string) {
    return /(?:鞋码|码数|穿|尺码|size)\s*(?:欧码|EU|is|:)?\s*(\d{2}(?:\.5)?)/i.exec(
      message,
    )?.[1] ?? null;
  }

  private normalizePlatform(platform: string) {
    const normalized = platform.trim().toLowerCase();
    if (normalized === '淘宝' || normalized === 'taobao') return 'taobao';
    if (normalized === '天猫' || normalized === 'tmall') return 'tmall';
    if (normalized === '京东' || normalized === 'jd') return 'jd';
    if (normalized === '得物' || normalized === 'dewu') return 'dewu';
    if (normalized === '拼多多' || normalized === 'pdd') return 'pdd';
    if (normalized === '抖音' || normalized === 'douyin') return 'douyin';
    return normalized;
  }

  private hashVector(vector: number[]) {
    return createHash('sha256').update(JSON.stringify(vector)).digest('hex');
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

  private async searchFastAnnShoesWithFallback(input: {
    keywords: string[];
    filters?: Record<string, unknown>;
    profile?: ProductProfileResult;
    assetId?: string;
    queryEmbedding: number[];
    queryImageUrl?: string | null;
    category?: string | null;
  }): Promise<SearchResult> {
    try {
      const candidates = this.searchProvider.searchFastAnnShoes
        ? await this.searchProvider.searchFastAnnShoes(input)
        : await this.searchProvider.searchShoes(input);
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

  private async withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    return Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        setTimeout(() => reject(new Error('SESSION_TASK_TIMEOUT')), timeoutMs);
      }),
    ]);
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
