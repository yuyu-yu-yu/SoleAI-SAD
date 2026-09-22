import { Injectable, NotFoundException } from '@nestjs/common';
import { CandidateItem } from '@prisma/client';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { createId } from '../../../common/utils/id';

@Injectable()
export class SuggestionsService {
  constructor(private readonly prisma: PrismaService) {}

  async getSuggestions(sessionId: string) {
    const session = await this.prisma.querySession.findUnique({ where: { id: sessionId } });
    if (!session) throw new NotFoundException('SESSION_NOT_FOUND');

    const snapshot = await this.prisma.candidateSnapshot.findFirst({
      where: { sessionId },
      orderBy: { createdAt: 'desc' },
      include: { items: { orderBy: { amount: 'asc' } } },
    });

    const inStockCount = snapshot?.items.filter((item) => item.stockStatus === 'in_stock').length ?? 0;
    const unknownStockCount = snapshot?.items.filter((item) => item.stockStatus === 'unknown').length ?? 0;
    const outOfStockCount = snapshot?.items.filter((item) => item.stockStatus === 'out_of_stock').length ?? 0;
    const hasFlagship = snapshot?.items.some((item) => item.shopType === 'flagship') ?? false;
    const topCandidate = this.pickTopCandidate(snapshot?.items ?? []);

    return {
      recommendationConclusion:
        topCandidate !== null
          ? `当前建议优先查看 ${topCandidate.title}，理由是${topCandidate.reason}。`
          : '当前候选结果不足，建议重新上传更清晰的鞋图或放宽筛选条件。',
      candidateSummary: {
        totalCount: snapshot?.items.length ?? 0,
        inStockCount,
        unknownStockCount,
        outOfStockCount,
        degraded: snapshot?.degraded ?? false,
        lowestPrice: snapshot?.items[0]
          ? {
              amount: snapshot.items[0].amount,
              currency: snapshot.items[0].currency,
            }
          : null,
      },
      topCandidate,
      cards: [
        {
          cardId: createId('card'),
          title: '只看有货',
          actionType: 'apply_filter',
          payload: { stockOnly: true },
          triggerReason: '首版货源至少区分有货 / 无货 / 未知。',
        },
        {
          cardId: createId('card'),
          title: hasFlagship ? '优先旗舰店' : '保留全部店铺',
          actionType: 'apply_filter',
          payload: hasFlagship ? { shopType: 'flagship' } : {},
          triggerReason: hasFlagship ? '当前候选中存在旗舰店结果。' : '当前候选中旗舰店信息不足。',
        },
        {
          cardId: createId('card'),
          title: '继续压低预算',
          actionType: 'ask_user',
          payload: { question: '你是否希望只看更低预算内的结果？' },
          triggerReason: '当前候选已经按价格升序排列，可继续用预算收敛。',
        },
      ],
      nextRefineOptions: [
        { title: '只看有货', message: '只看有货的结果' },
        { title: '限制预算', message: '只看500以内' },
        { title: '优先旗舰店', message: '优先旗舰店' },
      ],
    };
  }

  private pickTopCandidate(items: CandidateItem[]) {
    if (items.length === 0) return null;

    const inStockLowest = items.find((item) => item.stockStatus === 'in_stock') ?? null;
    const candidate = inStockLowest ?? items[0];
    const reason =
      candidate.stockStatus === 'in_stock'
        ? '它在当前结果中价格靠前且标记为有货'
        : '它是当前结果中的低价候选，但库存需要确认';

    return {
      candidateItemId: candidate.id,
      title: candidate.title,
      platformName: candidate.platformName,
      price: {
        amount: candidate.amount,
        currency: candidate.currency,
      },
      stockStatus: candidate.stockStatus,
      reason,
    };
  }
}
