import { Injectable } from '@nestjs/common';
import { CandidateSeed } from '../../../adapters/search-provider/search-provider.interface';
import { MOCK_SHOE_ITEMS } from '../../../adapters/search-provider/mock-search-provider.service';

@Injectable()
export class FallbackService {
  buildFallbackReason(reason: string) {
    return {
      degraded: true,
      reason,
      userMessage: '当前使用稳定演示候选结果，主链路仍可继续体验。',
    };
  }

  getStableCandidateSeeds(reason: string): CandidateSeed[] {
    return MOCK_SHOE_ITEMS.slice(0, 2).map((item) => ({
      ...item,
      rawPayload: {
        ...item.rawPayload,
        fallback: true,
        fallbackReason: reason,
      },
      recommendationReason: [...item.recommendationReason, '稳定演示兜底结果'],
    }));
  }
}
