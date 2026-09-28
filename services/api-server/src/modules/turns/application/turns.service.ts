import {
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { createId } from '../../../common/utils/id';
import { fromJson, toJsonArrayString, toJsonString } from '../../../common/utils/json';
import { MODEL_ADAPTER, ModelAdapter, ProductProfileResult } from '../../../adapters/model/model-adapter.interface';
import {
  CandidateSeed,
  SEARCH_PROVIDER,
  SearchProvider,
} from '../../../adapters/search-provider/search-provider.interface';
import { FallbackService } from '../../fallback/application/fallback.service';
import { CandidatesService } from '../../candidates/application/candidates.service';
import { SuggestionsService } from '../../suggestions/application/suggestions.service';
import { ConversationContextService } from '../../conversation/application/conversation-context.service';
import { FilterStateService } from '../../conversation/application/filter-state.service';
import { UserMemoryExtractionService } from '../../user-memory/application/user-memory-extraction.service';
import { CreateTurnDto } from '../dto/create-turn.dto';

interface SearchResult {
  candidates: CandidateSeed[];
  fallback: ReturnType<FallbackService['buildFallbackReason']> | null;
}

@Injectable()
export class TurnsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(MODEL_ADAPTER)
    private readonly model: ModelAdapter,
    @Inject(SEARCH_PROVIDER)
    private readonly searchProvider: SearchProvider,
    private readonly fallbackService: FallbackService,
    private readonly candidatesService: CandidatesService,
    private readonly suggestionsService: SuggestionsService,
    private readonly conversationContext: ConversationContextService,
    private readonly filterState: FilterStateService,
    private readonly userMemoryExtraction: UserMemoryExtractionService,
  ) {}

  async createTurn(sessionId: string, dto: CreateTurnDto) {
    this.validateCreateTurnDto(dto);

    const session = await this.prisma.querySession.findUnique({
      where: { id: sessionId },
      include: {
        profileSnapshot: true,
        queryImagePreprocessSnapshots: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
    });
    if (!session) throw new NotFoundException('SESSION_NOT_FOUND');

    const nextTurnIndex = session.currentTurnIndex + 1;
    const turnId = createId('turn');
    const keywords = session.profileSnapshot
      ? fromJson<string[]>(session.profileSnapshot.keywordsJson, [])
      : ['shoe'];
    const profile = session.profileSnapshot ? this.buildProfileFromSnapshot(session.profileSnapshot) : null;
    await this.conversationContext.createMessage({
      sessionId,
      turnIndex: nextTurnIndex,
      role: 'user',
      content: dto.message,
      metadata: { source: 'turn_api' },
    });

    const context = await this.conversationContext.buildContext({
      sessionId,
      turnIndex: nextTurnIndex,
      latestUserMessage: dto.message,
      productProfile: profile,
    });
    const parsedTurn = await this.model.parseConversationTurn(context);
    const currentFilter = this.filterState.normalizeState(context.effectiveFilter);
    const filterMerge = this.filterState.merge(currentFilter, parsedTurn, {
      promptVersion: context.prompt.version,
      schemaVersion: context.profileSchema.version,
      outputSchemaVersion: context.outputSchema.version,
    });
    const latestPreprocess = session.queryImagePreprocessSnapshots[0] ?? null;
    const queryEmbedding = latestPreprocess
      ? fromJson<number[]>(latestPreprocess.embeddingVectorJson, []).filter(
          (value): value is number => typeof value === 'number' && Number.isFinite(value),
        )
      : [];
    const searchResult = await this.searchShoesWithFallback({
      keywords,
      filters: filterMerge.effectiveFilter,
      profile,
      assetId: session.assetId,
      queryEmbedding: queryEmbedding.length > 0 ? queryEmbedding : undefined,
    });
    const { candidates, fallback } = searchResult;
    const candidateSnapshotId = createId('cand_snap');

    await this.prisma.$transaction(async (tx) => {
      await tx.sessionTurn.create({
        data: {
          id: turnId,
          sessionId,
          turnIndex: nextTurnIndex,
          message: dto.message,
          parsedFilterJson: toJsonString({
            ...parsedTurn,
            effectiveFilter: filterMerge.effectiveFilter,
          }),
        },
      });

      await tx.filterSnapshot.create({
        data: {
          id: createId('filter_snap'),
          ...this.filterState.toSnapshotData({
            sessionId,
            turnIndex: nextTurnIndex,
            effectiveFilter: filterMerge.effectiveFilter,
            rawJson: filterMerge.rawJson,
          }),
        },
      });

      await tx.candidateSnapshot.create({
        data: {
          id: candidateSnapshotId,
          sessionId,
          turnIndex: nextTurnIndex,
          degraded: fallback !== null,
          appliedFilterJson: toJsonString({
            ...filterMerge.rawJson,
            fallbackReason: fallback?.reason ?? null,
          }),
          items: {
            create: candidates.map((item, index) => ({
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

      await tx.conversationMessage.create({
        data: {
          id: createId('conv_msg'),
          sessionId,
          turnIndex: nextTurnIndex,
          role: 'assistant',
          content: parsedTurn.assistantMessage,
          metadataJson: toJsonString({
            intent: parsedTurn.intent,
            confidence: parsedTurn.confidence,
            promptVersion: context.prompt.version,
            schemaVersion: context.profileSchema.version,
            outputSchemaVersion: context.outputSchema.version,
            droppedFields: filterMerge.droppedFields,
            fallbackReason: fallback?.reason ?? null,
          }),
        },
      });

      await tx.querySession.update({
        where: { id: sessionId },
        data: {
          currentTurnIndex: nextTurnIndex,
          status: fallback ? 'degraded_ready' : 'ready',
          stage: 'candidate_ready',
          degraded: fallback !== null,
        },
      });

      if (fallback) {
        await tx.fallbackSnapshot.create({
          data: {
            id: createId('fallback_snap'),
            sessionId,
            reason: fallback.reason,
            payloadJson: toJsonString(fallback),
          },
        });
      }
    });

    if (latestPreprocess) {
      await this.candidatesService.createPaginationCursorForSnapshot({
        sessionId,
        candidateSnapshotId,
        preprocessSnapshotId: latestPreprocess.id,
        filter: filterMerge.rawJson,
        offset: candidates.length,
        sortRule: this.toString(filterMerge.effectiveFilter.sortRule),
      });
    }

    const summary = await this.conversationContext.maybeUpdateSummary({
      sessionId,
      turnIndex: nextTurnIndex,
      effectiveFilter: filterMerge.effectiveFilter,
      promptVersion: context.prompt.version,
      schemaVersion: context.profileSchema.version,
      outputSchemaVersion: context.outputSchema.version,
    });
    const memoryProposals = session.userId
      ? await this.userMemoryExtraction.createProposalsFromTurn({
          userId: session.userId,
          sessionId,
          turnIndex: nextTurnIndex,
          message: dto.message,
        })
      : [];

    const updatedCandidates = await this.candidatesService.getCurrentCandidates(sessionId);
    const updatedSuggestions = await this.suggestionsService.getSuggestions(sessionId);

    return {
      turn: {
        turnId,
        turnIndex: nextTurnIndex,
        message: dto.message,
        parsedFilter: parsedTurn,
      },
      assistantMessage: parsedTurn.assistantMessage,
      effectiveFilter: filterMerge.effectiveFilter,
      conversationState: {
        promptVersion: context.prompt.version,
        schemaVersion: context.profileSchema.version,
        outputSchemaVersion: context.outputSchema.version,
        summaryCoveredTurnIndex: summary?.coveredTurnIndex ?? null,
        recentMessageCount: context.recentMessages.length,
        userMemoryContextIncluded: context.userMemoryContext !== null && context.userMemoryContext !== undefined,
      },
      memoryProposals: {
        createdCount: memoryProposals.length,
        items: memoryProposals,
      },
      session: {
        sessionId,
        status: fallback ? 'degraded_ready' : 'ready',
        stage: 'candidate_ready',
        degraded: fallback !== null,
      },
      candidates: updatedCandidates,
      suggestions: updatedSuggestions,
      fallback,
    };
  }

  private validateCreateTurnDto(dto: CreateTurnDto) {
    if (!dto || typeof dto !== 'object') {
      throw new BadRequestException('TURN_BODY_REQUIRED');
    }

    if (!dto.message || typeof dto.message !== 'string' || dto.message.trim().length === 0) {
      throw new BadRequestException('TURN_MESSAGE_REQUIRED');
    }
  }

  private async searchShoesWithFallback(input: {
    keywords: string[];
    filters?: Record<string, unknown>;
    profile?: ProductProfileResult | null;
    assetId?: string;
    queryEmbedding?: number[];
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

  private buildProfileFromSnapshot(snapshot: {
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
}
