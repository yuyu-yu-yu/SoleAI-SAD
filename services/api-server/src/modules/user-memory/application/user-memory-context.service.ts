import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import {
  USER_MEMORY_CONTEXT_ADAPTER,
  UserMemoryContextAdapter,
} from './user-memory-context-adapter.interface';

export interface UserMemoryContext {
  userId: string;
  category: string;
  blocks: Array<{
    blockId: string;
    blockType: string;
    scope: string;
    payload: Record<string, unknown>;
    sensitivity: string;
    schemaVersion: string;
  }>;
  derived: {
    preferredPlatforms: string[];
    excludedPlatforms: string[];
    shoeSize: string | null;
    preferredColors: string[];
    favoriteBrands: string[];
    trustedStores: string[];
    maxDeliveryDays: number | null;
    responseStyle: string | null;
    shoppingGender: 'male' | 'female' | null;
  };
}

@Injectable()
export class UserMemoryContextService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(USER_MEMORY_CONTEXT_ADAPTER)
    private readonly contextAdapter: UserMemoryContextAdapter,
  ) {}

  async getContext(userId: string, category = 'global'): Promise<UserMemoryContext> {
    const blocks = await this.prisma.userProfileBlock.findMany({
      where: {
        userId,
        status: 'active',
        OR: [{ scope: 'global' }, { scope: category }],
      },
      orderBy: [{ updatedAt: 'desc' }],
    });
    return this.contextAdapter.toContext({ userId, category, blocks });
  }

  async getDefaultFilter(userId: string, category = 'shoe') {
    const context = await this.getContext(userId, category);
    const filter: Record<string, unknown> = {
      platformsExclude: context.derived.excludedPlatforms.map((platform) =>
        this.normalizePlatform(platform),
      ),
    };
    const preferredPlatforms = context.derived.preferredPlatforms
      .map((platform) => this.normalizePlatform(platform))
      .filter((platform) => platform.length > 0);
    if (preferredPlatforms.length > 0) {
      filter.platformsInclude = [...new Set(preferredPlatforms)];
    }
    if (context.derived.favoriteBrands.length === 1) {
      filter.brand = context.derived.favoriteBrands[0];
    }
    if (context.derived.preferredColors.length === 1) {
      filter.color = context.derived.preferredColors[0];
    }
    if (context.derived.shoeSize) {
      filter.size = context.derived.shoeSize;
    }
    return filter;
  }

  private normalizePlatform(platform: string) {
    const normalized = platform.trim().toLowerCase();
    if (normalized === '淘宝' || normalized === 'taobao') return 'taobao';
    if (normalized === '天猫' || normalized === 'tmall') return 'tmall';
    if (normalized === '京东' || normalized === 'jd') return 'jd';
    if (normalized === '得物' || normalized === 'dewu') return 'dewu';
    if (normalized === '拼多多' || normalized === 'pdd') return 'pdd';
    if (normalized === '抖音' || normalized === 'douyin') return 'douyin';
    return normalized;
  }

}
