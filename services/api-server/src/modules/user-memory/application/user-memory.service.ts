import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, UserMemoryProposal } from '@prisma/client';
import { createId } from '../../../common/utils/id';
import { fromJson, toJsonString } from '../../../common/utils/json';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { CreateUserProfileBlockDto, UpdateUserProfileBlockDto } from '../dto/user-memory.dto';
import { UserProfileSchemaRegistryService } from './user-profile-schema-registry.service';

const BLOCK_TYPES = new Set([
  'identity_basic',
  'body_measurements',
  'size_profile',
  'shopping_preferences',
  'platform_preferences',
  'brand_store_preferences',
  'category_preferences',
  'delivery_preferences',
  'interaction_preferences',
]);

@Injectable()
export class UserMemoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly schemaRegistry: UserProfileSchemaRegistryService,
  ) {}

  async getProfile(userId: string) {
    const blocks = await this.prisma.userProfileBlock.findMany({
      where: { userId, status: 'active' },
      orderBy: [{ scope: 'asc' }, { blockType: 'asc' }, { updatedAt: 'desc' }],
      include: { indexes: true },
    });
    return {
      userId,
      blocks: blocks.map((block) => ({
        blockId: block.id,
        blockType: block.blockType,
        scope: block.scope,
        payload: fromJson<Record<string, unknown>>(block.payloadJson, {}),
        source: block.source,
        confidence: block.confidence,
        sensitivity: block.sensitivity,
        schemaVersion: block.schemaVersion,
        status: block.status,
        indexes: block.indexes.map((index) => ({
          key: index.key,
          value: index.value,
          scope: index.scope,
        })),
        createdAt: block.createdAt.toISOString(),
        updatedAt: block.updatedAt.toISOString(),
      })),
    };
  }

  async getLocalShoeSizePreference(deviceId?: string) {
    const userId = await this.ensureLocalPreferenceUser(deviceId);
    const block = await this.prisma.userProfileBlock.findFirst({
      where: {
        userId,
        blockType: 'size_profile',
        scope: 'shoe',
        status: 'active',
      },
      orderBy: { updatedAt: 'desc' },
    });
    const payload = block ? fromJson<Record<string, unknown>>(block.payloadJson, {}) : {};
    return {
      userId,
      deviceId: this.normalizeDeviceId(deviceId),
      shoeSize: typeof payload.shoeSize === 'string' ? payload.shoeSize : null,
      updatedAt: block?.updatedAt.toISOString() ?? null,
    };
  }

  async saveLocalShoeSizePreference(deviceId: string | undefined, shoeSize: string) {
    const normalizedSize = this.normalizeShoeSize(shoeSize);
    const userId = await this.ensureLocalPreferenceUser(deviceId);
    const payload = { shoeSize: normalizedSize };
    const existing = await this.prisma.userProfileBlock.findFirst({
      where: {
        userId,
        blockType: 'size_profile',
        scope: 'shoe',
        status: 'active',
      },
      orderBy: { updatedAt: 'desc' },
    });

    const block = existing
      ? await this.updateBlock(userId, existing.id, {
          blockType: 'size_profile',
          scope: 'shoe',
          payload,
          sensitivity: 'high',
        })
      : await this.createBlock(userId, {
          blockType: 'size_profile',
          scope: 'shoe',
          payload,
          source: 'mvp_local_preference',
          confidence: 1,
          sensitivity: 'high',
        });

    return {
      userId,
      deviceId: this.normalizeDeviceId(deviceId),
      shoeSize: normalizedSize,
      block,
    };
  }

  async createBlock(userId: string, dto: CreateUserProfileBlockDto) {
    this.validateBlockInput(dto);
    const blockType = dto.blockType;
    const scope = dto.scope ?? 'global';
    const schemaVersion = this.schemaRegistry.getSchemaVersion({ blockType, scope });
    const payload = dto.payload;
    const indexes = this.extractIndexes({
      userId,
      blockId: '',
      blockType,
      scope,
      payload,
    });
    const blockId = createId('profile_block');

    const block = await this.prisma.$transaction(async (tx) => {
      const created = await tx.userProfileBlock.create({
        data: {
          id: blockId,
          userId,
          blockType,
          scope,
          payloadJson: toJsonString(payload),
          source: dto.source ?? 'user_edit',
          confidence: dto.confidence ?? 1,
          sensitivity: dto.sensitivity ?? this.inferSensitivity(blockType),
          schemaVersion,
        },
      });
      await this.createIndexes(tx, indexes.map((index) => ({ ...index, blockId })));
      await this.createAudit(tx, {
        userId,
        blockId,
        action: 'create_block',
        source: dto.source ?? 'user_edit',
        after: { blockType, scope, payload },
      });
      return created;
    });

    return this.toBlockView(block);
  }

  async updateBlock(userId: string, blockId: string, dto: UpdateUserProfileBlockDto) {
    const existing = await this.prisma.userProfileBlock.findFirst({
      where: { id: blockId, userId, status: 'active' },
    });
    if (!existing) throw new NotFoundException('USER_PROFILE_BLOCK_NOT_FOUND');

    const blockType = dto.blockType ?? existing.blockType;
    const scope = dto.scope ?? existing.scope;
    const payload = dto.payload ?? fromJson<Record<string, unknown>>(existing.payloadJson, {});
    this.validateBlockInput({ blockType, scope, payload, sensitivity: dto.sensitivity });
    const schemaVersion = this.schemaRegistry.getSchemaVersion({ blockType, scope });
    const indexes = this.extractIndexes({ userId, blockId, blockType, scope, payload });

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.userProfileIndex.deleteMany({ where: { blockId } });
      const result = await tx.userProfileBlock.update({
        where: { id: blockId },
        data: {
          blockType,
          scope,
          payloadJson: toJsonString(payload),
          sensitivity: dto.sensitivity ?? existing.sensitivity,
          schemaVersion,
          status: dto.status ?? existing.status,
        },
      });
      await this.createIndexes(tx, indexes);
      await this.createAudit(tx, {
        userId,
        blockId,
        action: 'update_block',
        source: 'user_edit',
        before: this.toBlockView(existing),
        after: { blockType, scope, payload },
      });
      return result;
    });

    return this.toBlockView(updated);
  }

  async deleteBlock(userId: string, blockId: string) {
    const existing = await this.prisma.userProfileBlock.findFirst({
      where: { id: blockId, userId, status: 'active' },
    });
    if (!existing) throw new NotFoundException('USER_PROFILE_BLOCK_NOT_FOUND');
    await this.prisma.$transaction(async (tx) => {
      await tx.userProfileIndex.deleteMany({ where: { blockId } });
      await tx.userProfileBlock.update({ where: { id: blockId }, data: { status: 'deleted' } });
      await this.createAudit(tx, {
        userId,
        blockId,
        action: 'delete_block',
        source: 'user_edit',
        before: this.toBlockView(existing),
      });
    });
    return { blockId, status: 'deleted' };
  }

  async listProposals(userId: string) {
    const proposals = await this.prisma.userMemoryProposal.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'desc' }],
      take: 100,
    });
    return { items: proposals.map((proposal) => this.toProposalView(proposal)) };
  }

  async confirmProposal(userId: string, proposalId: string) {
    const proposal = await this.prisma.userMemoryProposal.findFirst({
      where: { id: proposalId, userId, status: 'pending' },
    });
    if (!proposal) throw new NotFoundException('USER_MEMORY_PROPOSAL_NOT_FOUND');
    const payload = fromJson<Record<string, unknown>>(proposal.payloadJson, {});
    const blockId = createId('profile_block');
    const indexes = this.extractIndexes({
      userId,
      blockId,
      blockType: proposal.blockType,
      scope: proposal.scope,
      payload,
    });

    const block = await this.prisma.$transaction(async (tx) => {
      const created = await tx.userProfileBlock.create({
        data: {
          id: blockId,
          userId,
          blockType: proposal.blockType,
          scope: proposal.scope,
          payloadJson: proposal.payloadJson,
          source: 'user_confirmed_proposal',
          confidence: proposal.confidence,
          sensitivity: proposal.sensitivity,
          schemaVersion: proposal.schemaVersion,
        },
      });
      await this.createIndexes(tx, indexes);
      await tx.userMemoryProposal.update({
        where: { id: proposal.id },
        data: { status: 'confirmed' },
      });
      await this.createAudit(tx, {
        userId,
        blockId,
        proposalId,
        action: 'confirm_proposal',
        source: 'user_confirmation',
        after: { blockType: proposal.blockType, scope: proposal.scope, payload },
      });
      return created;
    });

    return { proposal: { ...this.toProposalView(proposal), status: 'confirmed' }, block: this.toBlockView(block) };
  }

  async rejectProposal(userId: string, proposalId: string) {
    const proposal = await this.prisma.userMemoryProposal.findFirst({
      where: { id: proposalId, userId, status: 'pending' },
    });
    if (!proposal) throw new NotFoundException('USER_MEMORY_PROPOSAL_NOT_FOUND');
    await this.prisma.$transaction(async (tx) => {
      await tx.userMemoryProposal.update({ where: { id: proposal.id }, data: { status: 'rejected' } });
      await this.createAudit(tx, {
        userId,
        proposalId,
        action: 'reject_proposal',
        source: 'user_confirmation',
        before: this.toProposalView(proposal),
      });
    });
    return { proposalId, status: 'rejected' };
  }

  async createProposal(input: {
    userId: string;
    sessionId?: string;
    turnIndex?: number;
    blockType: string;
    scope?: string;
    payload: Record<string, unknown>;
    sourceText?: string;
    reason?: string;
    confidence?: number;
    sensitivity?: string;
  }) {
    this.validateBlockInput({
      blockType: input.blockType,
      scope: input.scope,
      payload: input.payload,
      sensitivity: input.sensitivity as 'low' | 'medium' | 'high' | undefined,
    });
    const scope = input.scope ?? 'global';
    const schemaVersion = this.schemaRegistry.getSchemaVersion({ blockType: input.blockType, scope });
    const payloadJson = toJsonString(input.payload);
    const existingPending = await this.prisma.userMemoryProposal.findFirst({
      where: {
        userId: input.userId,
        blockType: input.blockType,
        scope,
        payloadJson,
        status: 'pending',
      },
    });
    if (existingPending) return null;
    const proposal = await this.prisma.userMemoryProposal.create({
      data: {
        id: createId('mem_prop'),
        userId: input.userId,
        sessionId: input.sessionId,
        turnIndex: input.turnIndex,
        blockType: input.blockType,
        scope,
        payloadJson,
        sourceText: input.sourceText,
        reason: input.reason,
        confidence: input.confidence ?? 0.75,
        sensitivity: input.sensitivity ?? this.inferSensitivity(input.blockType),
        schemaVersion,
      },
    });
    return this.toProposalView(proposal);
  }

  private validateBlockInput(dto: {
    blockType: string;
    scope?: string;
    payload: Record<string, unknown>;
    sensitivity?: string;
  }) {
    if (!dto || typeof dto !== 'object') throw new BadRequestException('USER_PROFILE_BLOCK_BODY_REQUIRED');
    if (!BLOCK_TYPES.has(dto.blockType)) throw new BadRequestException('USER_PROFILE_BLOCK_TYPE_UNSUPPORTED');
    if (!dto.payload || typeof dto.payload !== 'object' || Array.isArray(dto.payload)) {
      throw new BadRequestException('USER_PROFILE_BLOCK_PAYLOAD_REQUIRED');
    }
    if (dto.sensitivity && !['low', 'medium', 'high'].includes(dto.sensitivity)) {
      throw new BadRequestException('USER_PROFILE_SENSITIVITY_INVALID');
    }
  }

  private extractIndexes(input: {
    userId: string;
    blockId: string;
    blockType: string;
    scope: string;
    payload: Record<string, unknown>;
  }) {
    const indexes: Array<{
      id: string;
      userId: string;
      blockId: string;
      key: string;
      value: string;
      scope: string;
      blockType: string;
    }> = [];
    const add = (key: string, value: unknown) => {
      if (
        (typeof value === 'string' && value.length > 0) ||
        (typeof value === 'number' && Number.isFinite(value)) ||
        typeof value === 'boolean'
      ) {
        indexes.push({
          id: createId('profile_idx'),
          userId: input.userId,
          blockId: input.blockId,
          key,
          value: String(value),
          scope: input.scope,
          blockType: input.blockType,
        });
      }
    };
    const addArray = (key: string, value: unknown) => {
      if (!Array.isArray(value)) return;
      value.forEach((item) => add(key, item));
    };

    addArray('preferredPlatform', input.payload.preferredPlatforms);
    addArray('excludedPlatform', input.payload.excludedPlatforms);
    addArray('favoriteBrand', input.payload.favoriteBrands);
    addArray('dislikedBrand', input.payload.dislikedBrands);
    addArray('trustedStore', input.payload.trustedStores);
    addArray('blockedStore', input.payload.blockedStores);
    addArray('preferredColor', input.payload.preferredColors);
    addArray('preferredStyle', input.payload.preferredStyles);
    add('shoeSize', input.payload.shoeSize);
    add('heightCm', input.payload.heightCm);
    add('weightKg', input.payload.weightKg);
    add('chestCm', input.payload.chestCm);
    add('waistCm', input.payload.waistCm);
    add('hipCm', input.payload.hipCm);
    add('footLength', input.payload.footLength);
    add('footWidth', input.payload.footWidth);
    add('city', input.payload.city);
    add('maxDeliveryDays', input.payload.maxDeliveryDays);
    add('responseStyle', input.payload.responseStyle);
    return indexes;
  }

  private async createIndexes(
    tx: Prisma.TransactionClient,
    indexes: Array<{
      id: string;
      userId: string;
      blockId: string;
      key: string;
      value: string;
      scope: string;
      blockType: string;
    }>,
  ) {
    if (indexes.length === 0) return;
    await tx.userProfileIndex.createMany({ data: indexes });
  }

  private async createAudit(
    tx: Prisma.TransactionClient,
    input: {
      userId: string;
      blockId?: string;
      proposalId?: string;
      action: string;
      source: string;
      before?: unknown;
      after?: unknown;
    },
  ) {
    await tx.userMemoryAuditLog.create({
      data: {
        id: createId('mem_audit'),
        userId: input.userId,
        blockId: input.blockId,
        proposalId: input.proposalId,
        action: input.action,
        source: input.source,
        beforeJson: toJsonString(input.before ?? {}),
        afterJson: toJsonString(input.after ?? {}),
      },
    });
  }

  private toBlockView(block: {
    id: string;
    blockType: string;
    scope: string;
    payloadJson: string;
    source: string;
    confidence: number;
    sensitivity: string;
    schemaVersion: string;
    status: string;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      blockId: block.id,
      blockType: block.blockType,
      scope: block.scope,
      payload: fromJson<Record<string, unknown>>(block.payloadJson, {}),
      source: block.source,
      confidence: block.confidence,
      sensitivity: block.sensitivity,
      schemaVersion: block.schemaVersion,
      status: block.status,
      createdAt: block.createdAt.toISOString(),
      updatedAt: block.updatedAt.toISOString(),
    };
  }

  private toProposalView(proposal: UserMemoryProposal) {
    return {
      proposalId: proposal.id,
      userId: proposal.userId,
      sessionId: proposal.sessionId,
      turnIndex: proposal.turnIndex,
      blockType: proposal.blockType,
      scope: proposal.scope,
      payload: fromJson<Record<string, unknown>>(proposal.payloadJson, {}),
      sourceText: proposal.sourceText,
      reason: proposal.reason,
      status: proposal.status,
      confidence: proposal.confidence,
      sensitivity: proposal.sensitivity,
      schemaVersion: proposal.schemaVersion,
      createdAt: proposal.createdAt.toISOString(),
      updatedAt: proposal.updatedAt.toISOString(),
    };
  }

  private inferSensitivity(blockType: string) {
    return blockType === 'body_measurements' || blockType === 'size_profile' ? 'high' : 'low';
  }

  private async ensureLocalPreferenceUser(deviceId?: string) {
    const normalizedDeviceId = this.normalizeDeviceId(deviceId);
    const userId = `user_local_${normalizedDeviceId}`;
    await this.prisma.user.upsert({
      where: { id: userId },
      update: {},
      create: {
        id: userId,
        email: `${normalizedDeviceId}@local.mvp`,
        displayName: 'Local MVP User',
      },
    });
    return userId;
  }

  private normalizeDeviceId(deviceId?: string) {
    const raw = deviceId?.trim() || 'default_device';
    return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'default_device';
  }

  private normalizeShoeSize(shoeSize: string) {
    if (typeof shoeSize !== 'string' || shoeSize.trim().length === 0) {
      throw new BadRequestException('SHOE_SIZE_REQUIRED');
    }
    const normalized = shoeSize.trim();
    if (!/^\d{2}(\.5)?$/.test(normalized)) {
      throw new BadRequestException('SHOE_SIZE_INVALID');
    }
    return normalized;
  }
}
