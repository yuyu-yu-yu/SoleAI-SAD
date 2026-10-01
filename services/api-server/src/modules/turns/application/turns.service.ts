import {
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { createId } from '../../../common/utils/id';
import { toJsonString } from '../../../common/utils/json';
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
import { SuggestionsService } from '../../suggestions/application/suggestions.service';
import { ConversationContextService } from '../../conversation/application/conversation-context.service';
import { FilterStateService } from '../../conversation/application/filter-state.service';
import { UserMemoryExtractionService } from '../../user-memory/application/user-memory-extraction.service';
import { CreateTurnDto } from '../dto/create-turn.dto';
import {
  CONVERSATION_INTENT_ADAPTER,
  ConversationIntentAdapter,
} from './conversation-intent-adapter.interface';

interface SearchResult {
  candidates: CandidateSeed[];
  fallback: ReturnType<FallbackService['buildFallbackReason']> | null;
}

@Injectable()
export class TurnsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CONVERSATION_INTENT_ADAPTER)
    private readonly conversationIntentAdapter: ConversationIntentAdapter,
    @Inject(SEARCH_PROVIDER)
    private readonly searchProvider: SearchProvider,
    @Inject(CANDIDATE_ITEM_ADAPTER)
    private readonly candidateItemAdapter: CandidateItemAdapter,
    @Inject(CANDIDATE_SEARCH_CONTEXT_ADAPTER)
    private readonly candidateSearchContextAdapter: CandidateSearchContextAdapter,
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
    const keywords = this.candidateSearchContextAdapter.toKeywords(
      session.profileSnapshot,
    );
    const profile = this.candidateSearchContextAdapter.toProfile(
      session.profileSnapshot,
    );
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
    const parsedTurn = await this.conversationIntentAdapter.parseTurn(context);
    const currentFilter = this.filterState.normalizeState(context.effectiveFilter);
    const stateChangingTurn = this.isStateChangingTurn(parsedTurn);

    if (!stateChangingTurn) {
      await this.prisma.$transaction(async (tx) => {
        await tx.sessionTurn.create({
          data: {
            id: turnId,
            sessionId,
            turnIndex: nextTurnIndex,
            message: dto.message,
            parsedFilterJson: toJsonString({
              ...parsedTurn,
              effectiveFilter: currentFilter,
              stateChangingTurn: false,
            }),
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
              stateChangingTurn: false,
            }),
          },
        });

        await tx.querySession.update({
          where: { id: sessionId },
          data: {
            currentTurnIndex: nextTurnIndex,
          },
        });
      });

      const summary = await this.conversationContext.maybeUpdateSummary({
        sessionId,
        turnIndex: nextTurnIndex,
        effectiveFilter: currentFilter,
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
        effectiveFilter: currentFilter,
        conversationState: {
          promptVersion: context.prompt.version,
          schemaVersion: context.profileSchema.version,
          outputSchemaVersion: context.outputSchema.version,
          summaryCoveredTurnIndex: summary?.coveredTurnIndex ?? null,
          recentMessageCount: context.recentMessages.length,
          userMemoryContextIncluded: context.userMemoryContext !== null && context.userMemoryContext !== undefined,
          stateChangingTurn: false,
        },
        memoryProposals: {
          createdCount: memoryProposals.length,
          items: memoryProposals,
        },
        session: {
          sessionId,
          status: session.status,
          stage: session.stage,
          degraded: session.degraded,
        },
        candidates: updatedCandidates,
        suggestions: updatedSuggestions,
        fallback: null,
      };
    }

    const filterMerge = this.filterState.merge(currentFilter, parsedTurn, {
      promptVersion: context.prompt.version,
      schemaVersion: context.profileSchema.version,
      outputSchemaVersion: context.outputSchema.version,
    });
    const latestPreprocess = session.queryImagePreprocessSnapshots[0] ?? null;
    const queryEmbedding =
      this.candidateSearchContextAdapter.toQueryEmbedding(latestPreprocess);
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
            create: candidates.map((item, index) =>
              this.candidateItemAdapter.toCandidateItemData({
                item,
                rank: index + 1,
                pageIndex: 0,
              }),
            ),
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
          stateChangingTurn: true,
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

  private isStateChangingTurn(parsedTurn: {
    intent: string;
    filterPatch?: Record<string, unknown>;
    filterRemove?: string[];
    shouldResetPreviousFilters?: boolean;
  }) {
    if (parsedTurn.intent === 'refine_filter' || parsedTurn.intent === 'reset_filter') {
      return true;
    }
    if (parsedTurn.shouldResetPreviousFilters === true) return true;
    if (Object.keys(parsedTurn.filterPatch ?? {}).length > 0) return true;
    return (parsedTurn.filterRemove ?? []).length > 0;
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

  private toString(value: unknown) {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
  }

}
