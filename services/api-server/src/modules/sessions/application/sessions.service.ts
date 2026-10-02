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
import { toJsonArrayString, toJsonString } from '../../../common/utils/json';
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

  async createTextSession(dto: CreateTextSessionDto, options: CreateSessionOptions = {}) {
    this.validateCreateTextSessionDto(dto);

    const sessionId = createId('sess');
    const assetId = createId('asset');
    const assetGroupId = createId('asset_group');
    const category = dto.categoryHint ?? 'shoe';
    const message = dto.message.trim();
    const keywords = this.normalizeKeywords(dto.keywords, message);
    const userMemoryContext = options.userId
      ? await this.userMemoryContext.getContext(options.userId, category)
      : null;
    const profile = this.buildTextProfile(
      message,
      keywords,
      userMemoryContext?.derived ?? null,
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

  private validateCreateTextSessionDto(dto: CreateTextSessionDto) {
    if (!dto || typeof dto !== 'object') {
      throw new BadRequestException('TEXT_SESSION_BODY_REQUIRED');
    }
    if (!dto.message || typeof dto.message !== 'string' || dto.message.trim().length === 0) {
      throw new BadRequestException('TEXT_SESSION_MESSAGE_REQUIRED');
    }
    if (dto.categoryHint && dto.categoryHint !== 'shoe') {
      throw new BadRequestException('ONLY_SHOE_CATEGORY_SUPPORTED_IN_MVP');
    }
  }

  private shouldStartProductSearch(message: string) {
    const normalized = message.trim();
    if (/^(你好|您好|嗨|哈喽|hello|hi|hey|谢谢|感谢|thanks|thank you|你是谁|你能做什么|在吗|辛苦了)[\s。！？!?]*$/i.test(normalized)) {
      return false;
    }
    return /鞋|运动|跑步|跑鞋|篮球鞋|板鞋|休闲鞋|小白鞋|sneaker|shoe|shoes|nike|耐克|adidas|阿迪|puma|彪马|asics|亚瑟士|new balance|淘宝|天猫|京东|得物|拼多多|预算|价格|价位|有货|现货|旗舰店|官方店|找|搜索|买|推荐.*鞋|\d{2,5}\s*(元|块|rmb|RMB|¥|以内|以下|以上)/i.test(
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
    return '我在。你可以直接发商品图片或描述想买的鞋，也可以问我当前候选里哪双更值得买。';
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
  ): ProductProfileResult {
    const lower = message.toLowerCase();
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
      category: 'unknown_shoes',
      brand: this.extractBrand(message) ?? memoryBrand,
      modelLine: null,
      colorFamily: colorFamily ?? memoryColor,
      colorway: null,
      shoeType: /跑鞋|running/.test(lower) ? 'running' : null,
      size: this.extractShoeSize(message) ?? memory?.shoeSize ?? null,
      color: colorFamily ?? memoryColor,
      styleTags: [],
      sceneTags: [],
      keywords: keywords.length > 0 ? keywords : ['shoe'],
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
