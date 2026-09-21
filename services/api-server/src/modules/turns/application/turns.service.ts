import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { createId } from '../../../common/utils/id';
import { fromJson, toJsonArrayString, toJsonString } from '../../../common/utils/json';
import { MockModelAdapterService } from '../../../adapters/model/mock-model-adapter.service';
import { MockSearchProviderService } from '../../../adapters/search-provider/mock-search-provider.service';
import { CreateTurnDto } from '../dto/create-turn.dto';

@Injectable()
export class TurnsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly model: MockModelAdapterService,
    private readonly searchProvider: MockSearchProviderService,
  ) {}

  async createTurn(sessionId: string, dto: CreateTurnDto) {
    const session = await this.prisma.querySession.findUnique({
      where: { id: sessionId },
      include: { profileSnapshot: true },
    });
    if (!session) throw new NotFoundException('SESSION_NOT_FOUND');

    const parsedFilter = await this.model.parseRefineMessage({ message: dto.message });
    const nextTurnIndex = session.currentTurnIndex + 1;
    const keywords = session.profileSnapshot
      ? fromJson<string[]>(session.profileSnapshot.keywordsJson, [])
      : ['shoe'];
    const candidates = await this.searchProvider.searchShoes({
      keywords,
      filters: parsedFilter,
    });

    await this.prisma.$transaction(async (tx) => {
      await tx.sessionTurn.create({
        data: {
          id: createId('turn'),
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
          sortRule: typeof parsedFilter.sortRule === 'string' ? parsedFilter.sortRule : 'price_asc',
          rawJson: toJsonString(parsedFilter),
        },
      });

      await tx.candidateSnapshot.create({
        data: {
          id: createId('cand_snap'),
          sessionId,
          turnIndex: nextTurnIndex,
          degraded: candidates.length === 0,
          appliedFilterJson: toJsonString(parsedFilter),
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
          status: candidates.length > 0 ? 'ready' : 'degraded_ready',
          stage: 'candidate_ready',
          degraded: candidates.length === 0,
        },
      });
    });

    return {
      turn: {
        turnId: createId('turn_ack'),
        turnIndex: nextTurnIndex,
        message: dto.message,
        parsedFilter,
      },
      session: {
        sessionId,
        status: candidates.length > 0 ? 'ready' : 'degraded_ready',
        stage: 'candidate_ready',
      },
    };
  }
}
