import { Injectable, NotFoundException } from '@nestjs/common';
import { CandidateItem } from '@prisma/client';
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

    const fallbackSnapshot = snapshot.degraded
      ? await this.prisma.fallbackSnapshot.findFirst({
          where: { sessionId },
          orderBy: { createdAt: 'desc' },
        })
      : null;

    return {
      candidateSnapshotId: snapshot.id,
      degraded: snapshot.degraded,
      appliedFilter: fromJson<Record<string, unknown>>(snapshot.appliedFilterJson, {}),
      fallback: snapshot.degraded
        ? this.buildFallbackView(fallbackSnapshot?.payloadJson ?? null)
        : null,
      items: snapshot.items.map((item, index) => ({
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
        decisionTags: this.buildDecisionTags(item, index + 1),
        decisionSupport: this.buildDecisionSupport(item, snapshot.items),
      })),
    };
  }

  async getCandidateDetail(candidateItemId: string) {
    const item = await this.prisma.candidateItem.findUnique({
      where: { id: candidateItemId },
      include: {
        snapshot: {
          include: {
            items: { orderBy: { amount: 'asc' } },
          },
        },
      },
    });
    if (!item) throw new NotFoundException('CANDIDATE_ITEM_NOT_FOUND');

    const priceRank = item.snapshot.items.findIndex((candidate) => candidate.id === item.id) + 1;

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
      rawPayload: fromJson<Record<string, unknown>>(item.rawPayloadJson, {}),
      decisionTags: this.buildDecisionTags(item, priceRank),
      decisionSupport: this.buildDecisionSupport(item, item.snapshot.items),
      priceHistoryReference: null,
      deliveryEtaReference: null,
    };
  }

  private buildFallbackView(payloadJson: string | null) {
    return (
      fromJson<Record<string, unknown> | null>(payloadJson, null) ?? {
        degraded: true,
        reason: 'UNKNOWN_FALLBACK',
        userMessage: '当前使用稳定演示候选结果，主链路仍可继续体验。',
      }
    );
  }

  private buildDecisionTags(item: CandidateItem, priceRank: number) {
    const tags: Array<{ code: string; label: string }> = [];

    if (priceRank === 1) tags.push({ code: 'LOWEST_PRICE', label: '当前最低价' });
    if (item.stockStatus === 'in_stock') tags.push({ code: 'IN_STOCK', label: '有货' });
    if (item.stockStatus === 'unknown') tags.push({ code: 'STOCK_UNKNOWN', label: '库存待确认' });
    if (item.stockStatus === 'out_of_stock') tags.push({ code: 'OUT_OF_STOCK', label: '当前无货' });
    if (item.shopType === 'flagship') tags.push({ code: 'FLAGSHIP', label: '旗舰店' });

    return tags;
  }

  private buildDecisionSupport(item: CandidateItem, sortedItems: CandidateItem[]) {
    const priceRank = sortedItems.findIndex((candidate) => candidate.id === item.id) + 1;
    const lowest = sortedItems[0] ?? item;
    const priceDelta = Number(item.amount) - Number(lowest.amount);

    return {
      priceRank,
      priceConclusion:
        priceRank === 1 ? '当前候选池最低价。' : `比当前最低价高 ${priceDelta.toFixed(2)} ${item.currency}。`,
      stockConclusion: this.buildStockConclusion(item.stockStatus),
      shopConclusion:
        item.shopType === 'flagship'
          ? '店铺类型为旗舰店，首版可作为更高可信度参考。'
          : '店铺类型不是旗舰店或信息不足，建议结合价格与库存判断。',
      priorityReason: this.buildPriorityReason(item, priceRank),
    };
  }

  private buildStockConclusion(stockStatus: string) {
    if (stockStatus === 'in_stock') return '当前标记为有货，适合优先查看。';
    if (stockStatus === 'out_of_stock') return '当前标记为无货，不适合立即下单。';
    return '库存状态未知，建议进入平台后确认。';
  }

  private buildPriorityReason(item: CandidateItem, priceRank: number) {
    if (priceRank === 1 && item.stockStatus === 'in_stock') return '价格最低且有货，当前优先级最高。';
    if (item.stockStatus === 'in_stock') return '当前有货，但价格不是最低。';
    if (priceRank === 1) return '价格最低，但库存状态需要确认。';
    return '可作为备选结果继续比较。';
  }
}
