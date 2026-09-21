import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { fromJson } from '../../../common/utils/json';

@Injectable()
export class CandidatesService {
  constructor(private readonly prisma: PrismaService) {}

  async getCurrentCandidates(sessionId: string) {
    const session = await this.prisma.querySession.findUnique({ where: { id: sessionId } });
    if (!session) throw new NotFoundException('SESSION_NOT_FOUND');

    const snapshot = await this.prisma.candidateSnapshot.findFirst({
      where: { sessionId },
      orderBy: { createdAt: 'desc' },
      include: { items: { orderBy: { amount: 'asc' } } },
    });
    if (!snapshot) throw new NotFoundException('CANDIDATE_SNAPSHOT_NOT_FOUND');

    return {
      candidateSnapshotId: snapshot.id,
      degraded: snapshot.degraded,
      appliedFilter: fromJson<Record<string, unknown>>(snapshot.appliedFilterJson, {}),
      items: snapshot.items.map((item) => ({
        candidateItemId: item.id,
        title: item.title,
        platformName: item.platformName,
        price: { amount: item.amount, currency: item.currency },
        shopName: item.shopName,
        shopType: item.shopType,
        stockStatus: item.stockStatus,
        coverImageUrl: item.coverImageUrl,
        productUrl: item.productUrl,
        matchSummary: fromJson<Record<string, boolean>>(item.matchSummaryJson, {}),
        normalizedAttributes: fromJson<Record<string, unknown>>(item.normalizedAttributesJson, {}),
        rawPayload: fromJson<Record<string, unknown>>(item.rawPayloadJson, {}),
        recommendationReason: fromJson<string[]>(item.recommendationReasonJson, []),
      })),
    };
  }

  async getCandidateDetail(candidateItemId: string) {
    const item = await this.prisma.candidateItem.findUnique({ where: { id: candidateItemId } });
    if (!item) throw new NotFoundException('CANDIDATE_ITEM_NOT_FOUND');

    return {
      candidateItemId: item.id,
      title: item.title,
      platformName: item.platformName,
      price: { amount: item.amount, currency: item.currency },
      shop: {
        shopName: item.shopName,
        shopType: item.shopType,
      },
      stockStatus: item.stockStatus,
      productUrl: item.productUrl,
      coverImageUrl: item.coverImageUrl,
      recommendationReason: fromJson<string[]>(item.recommendationReasonJson, []),
      matchSummary: fromJson<Record<string, boolean>>(item.matchSummaryJson, {}),
      normalizedAttributes: fromJson<Record<string, unknown>>(item.normalizedAttributesJson, {}),
    };
  }
}
