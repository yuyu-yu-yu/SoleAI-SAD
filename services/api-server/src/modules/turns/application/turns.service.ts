import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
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
  ) {}

  async createTurn(sessionId: string, dto: CreateTurnDto) {
    this.validateCreateTurnDto(dto);

    const session = await this.prisma.querySession.findUnique({
      where: { id: sessionId },
      include: { profileSnapshot: true },
    });
    if (!session) throw new NotFoundException('SESSION_NOT_FOUND');

    const parsedFilter = await this.model.parseRefineMessage({ message: dto.message });
    const nextTurnIndex = session.currentTurnIndex + 1;
    const turnId = createId('turn');
    const keywords = session.profileSnapshot
      ? fromJson<string[]>(session.profileSnapshot.keywordsJson, [])
      : ['shoe'];
    const profile = session.profileSnapshot ? this.buildProfileFromSnapshot(session.profileSnapshot) : null;
    const searchResult = await this.searchShoesWithFallback({
      keywords,
      filters: parsedFilter,
      profile,
    });
    const { candidates, fallback } = searchResult;

    await this.prisma.$transaction(async (tx) => {
      await tx.sessionTurn.create({
        data: {
          id: turnId,
          sessionId,
          turnIndex: nextTurnIndex,
          message: dto.message,
          parsedFilterJson: toJsonString(parsedFilter),
        },
      });

      await tx.filterSnapshot.create({
        data: {
          id: createId('filter_snap'),
          sessionId,
          turnIndex: nextTurnIndex,
          priceMax: typeof parsedFilter.priceMax === 'string' ? parsedFilter.priceMax : null,
          timeConstraintDays:
            typeof parsedFilter.timeConstraintDays === 'number' ? parsedFilter.timeConstraintDays : null,
          urgentDeliveryPreferred: parsedFilter.urgentDeliveryPreferred === true,
          stockOnly: parsedFilter.stockOnly === true,
          color: typeof parsedFilter.color === 'string' ? parsedFilter.color : null,
          brand: typeof parsedFilter.brand === 'string' ? parsedFilter.brand : null,
          platform: typeof parsedFilter.platform === 'string' ? parsedFilter.platform : null,
          sortRule: typeof parsedFilter.sortRule === 'string' ? parsedFilter.sortRule : 'price_asc',
          rawJson: toJsonString(parsedFilter),
        },
      });

      await tx.candidateSnapshot.create({
        data: {
          id: createId('cand_snap'),
          sessionId,
          turnIndex: nextTurnIndex,
          degraded: fallback !== null,
          appliedFilterJson: toJsonString({
            ...parsedFilter,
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

    const updatedCandidates = await this.candidatesService.getCurrentCandidates(sessionId);
    const updatedSuggestions = await this.suggestionsService.getSuggestions(sessionId);

    return {
      turn: {
        turnId,
        turnIndex: nextTurnIndex,
        message: dto.message,
        parsedFilter,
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
