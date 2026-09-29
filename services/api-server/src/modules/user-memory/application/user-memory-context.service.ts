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
    return {
      platformsExclude: context.derived.excludedPlatforms,
    };
  }

}
