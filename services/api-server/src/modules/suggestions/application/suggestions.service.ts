import { Injectable, NotFoundException } from '@nestjs/common';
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
      include: { items: true },
    });

    const inStockCount = snapshot?.items.filter((item) => item.stockStatus === 'in_stock').length ?? 0;
    const hasFlagship = snapshot?.items.some((item) => item.shopType === 'flagship') ?? false;

    return {
      recommendationConclusion:
        inStockCount > 0
          ? '当前建议优先看有货且价格最低的同款候选。'
          : '当前库存不稳定，建议先保留未知库存结果并继续收敛条件。',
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
      ],
    };
  }
}
