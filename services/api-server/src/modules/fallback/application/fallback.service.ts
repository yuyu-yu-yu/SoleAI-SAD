import { Injectable } from '@nestjs/common';

@Injectable()
export class FallbackService {
  buildFallbackReason(reason: string) {
    return {
      degraded: true,
      reason,
      userMessage: '当前使用稳定演示候选结果，主链路仍可继续体验。',
    };
  }
}
