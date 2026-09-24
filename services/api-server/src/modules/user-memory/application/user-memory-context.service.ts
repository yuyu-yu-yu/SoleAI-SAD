import { Injectable } from '@nestjs/common';
import { fromJson } from '../../../common/utils/json';
import { PrismaService } from '../../../persistence/prisma/prisma.service';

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
  constructor(private readonly prisma: PrismaService) {}

  async getContext(userId: string, category = 'global'): Promise<UserMemoryContext> {
    const blocks = await this.prisma.userProfileBlock.findMany({
      where: {
        userId,
        status: 'active',
        OR: [{ scope: 'global' }, { scope: category }],
      },
      orderBy: [{ updatedAt: 'desc' }],
    });
    const normalizedBlocks = blocks.map((block) => ({
      blockId: block.id,
      blockType: block.blockType,
      scope: block.scope,
      payload: fromJson<Record<string, unknown>>(block.payloadJson, {}),
      sensitivity: block.sensitivity,
      schemaVersion: block.schemaVersion,
    }));

    return {
      userId,
      category,
      blocks: normalizedBlocks,
      derived: this.deriveContext(normalizedBlocks),
    };
  }

  async getDefaultFilter(userId: string, category = 'shoe') {
    const context = await this.getContext(userId, category);
    return {
      platformsExclude: context.derived.excludedPlatforms,
    };
  }

  private deriveContext(
    blocks: UserMemoryContext['blocks'],
  ): UserMemoryContext['derived'] {
    const preferredPlatforms = new Set<string>();
    const excludedPlatforms = new Set<string>();
    const preferredColors = new Set<string>();
    const favoriteBrands = new Set<string>();
    const trustedStores = new Set<string>();
    let shoeSize: string | null = null;
    let maxDeliveryDays: number | null = null;
    let responseStyle: string | null = null;

    for (const block of blocks) {
      const payload = block.payload;
      this.toStringArray(payload.preferredPlatforms).forEach((item) => preferredPlatforms.add(item));
      this.toStringArray(payload.excludedPlatforms).forEach((item) => excludedPlatforms.add(item));
      this.toStringArray(payload.preferredColors).forEach((item) => preferredColors.add(item));
      this.toStringArray(payload.favoriteBrands).forEach((item) => favoriteBrands.add(item));
      this.toStringArray(payload.trustedStores).forEach((item) => trustedStores.add(item));
      if (!shoeSize && typeof payload.shoeSize === 'string') shoeSize = payload.shoeSize;
      if (typeof payload.maxDeliveryDays === 'number') maxDeliveryDays = payload.maxDeliveryDays;
      if (!responseStyle && typeof payload.responseStyle === 'string') responseStyle = payload.responseStyle;
    }

    return {
      preferredPlatforms: [...preferredPlatforms],
      excludedPlatforms: [...excludedPlatforms],
      shoeSize,
      preferredColors: [...preferredColors],
      favoriteBrands: [...favoriteBrands],
      trustedStores: [...trustedStores],
      maxDeliveryDays,
      responseStyle,
    };
  }

  private toStringArray(value: unknown) {
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  }
}

