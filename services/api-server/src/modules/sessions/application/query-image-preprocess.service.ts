import { BadRequestException, Inject, Injectable, InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import sharp = require('sharp');
import { ImageAsset } from '@prisma/client';
import { OBJECT_STORAGE_ADAPTER } from '../../../adapters/storage/storage.constants';
import { StorageAdapter, StoredImageRef } from '../../../adapters/storage/storage-adapter.interface';
import { createId } from '../../../common/utils/id';
import { fromJson, toJsonString } from '../../../common/utils/json';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { EMBEDDING_PROVIDER } from '../../product-pool/application/embedding.constants';
import { EmbeddingProvider, EmbeddingResult } from '../../product-pool/application/embedding-provider.interface';
import { ProductProfileResult } from '../../../adapters/model/model-adapter.interface';
import { NormalizedSubjectBoxDto } from '../dto/subject-selection.dto';

interface NormalizedSubjectBox {
  x: number;
  y: number;
  width: number;
  height: number;
  confidence?: number | null;
  label?: string | null;
}

interface CropAndEmbedResult {
  embedding: EmbeddingResult;
  queryImageUrl: string;
  cropImageRef: Record<string, unknown>;
  raw: Record<string, unknown>;
}

@Injectable()
export class QueryImagePreprocessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @Inject(OBJECT_STORAGE_ADAPTER)
    private readonly storage: StorageAdapter,
    @Inject(EMBEDDING_PROVIDER)
    private readonly embeddingProvider: EmbeddingProvider,
  ) {}

  async createInitial(input: {
    sessionId: string;
    asset: ImageAsset;
    profile: ProductProfileResult;
  }) {
    const detection = this.extractSubjectDetection(input.profile.raw);
    const detectedBoxes = this.normalizeDetectedBoxes(detection.detectedBoxes);
    const selectedBox = this.normalizeBox(detection.selectedBox ?? detectedBoxes[0]);
    const detectionStatus = this.toString(detection.status);
    const confidence = selectedBox?.confidence ?? null;

    if (
      !selectedBox ||
      detectionStatus === 'needs_user_selection' ||
      (confidence !== null && confidence < this.minConfidence())
    ) {
      const metadata = await this.safeImageMetadata(input.asset);
      const snapshot = await this.prisma.queryImagePreprocessSnapshot.create({
        data: {
          id: createId('query_pre'),
          sessionId: input.sessionId,
          assetId: input.asset.id,
          selectedBoxJson: '{}',
          detectedBoxesJson: toJsonString(detectedBoxes),
          selectionSource: 'auto',
          status: 'needs_user_selection',
          imageWidth: metadata.width ?? this.toInteger(detection.imageWidth),
          imageHeight: metadata.height ?? this.toInteger(detection.imageHeight),
          rawJson: toJsonString({
            reason: !selectedBox
              ? 'NO_VALID_SUBJECT_BOX'
              : detectionStatus === 'needs_user_selection'
                ? 'MODEL_REQUESTED_USER_SELECTION'
                : 'LOW_SUBJECT_DETECTION_CONFIDENCE',
            subjectDetection: detection.raw,
          }),
        },
      });
      return {
        snapshot,
        formatted: this.formatSnapshot(snapshot),
        queryEmbedding: null as number[] | null,
        queryImageUrl: null as string | null,
      };
    }

    return this.createEmbeddedSnapshot({
      sessionId: input.sessionId,
      asset: input.asset,
      selectedBox,
      detectedBoxes,
      selectionSource: 'auto',
      profile: input.profile,
      raw: {
        subjectDetection: detection.raw,
      },
    });
  }

  async createUserSelection(input: {
    sessionId: string;
    asset: ImageAsset;
    box: NormalizedSubjectBoxDto;
    selectionSource?: string;
    profile: ProductProfileResult | null;
  }) {
    const selectedBox = this.normalizeUserSelectionBox(input.box);
    if (!selectedBox) {
      throw new BadRequestException('INVALID_SUBJECT_SELECTION_BOX');
    }

    return this.createEmbeddedSnapshot({
      sessionId: input.sessionId,
      asset: input.asset,
      selectedBox,
      detectedBoxes: [selectedBox],
      selectionSource: input.selectionSource ?? 'user_adjusted',
      profile: input.profile,
      raw: {
        userSelection: input.box,
      },
    });
  }

  async getLatestFormatted(sessionId: string) {
    const snapshot = await this.prisma.queryImagePreprocessSnapshot.findFirst({
      where: { sessionId },
      orderBy: { createdAt: 'desc' },
    });
    return snapshot ? this.formatSnapshot(snapshot) : null;
  }

  formatSnapshot(snapshot: {
    id: string;
    assetId: string;
    selectedBoxJson: string;
    detectedBoxesJson: string;
    selectionSource: string;
    status: string;
    imageWidth: number | null;
    imageHeight: number | null;
    embeddingProvider: string | null;
    embeddingModel: string | null;
    embeddingDimension: number | null;
    embeddingVectorHash: string | null;
    embeddingVectorJson?: string;
    cropImageRefJson: string;
    rawJson: string;
    createdAt: Date;
  }) {
    return {
      preprocessSnapshotId: snapshot.id,
      assetId: snapshot.assetId,
      status: snapshot.status,
      selectedBox: fromJson<Record<string, unknown>>(snapshot.selectedBoxJson, {}),
      detectedBoxes: fromJson<unknown[]>(snapshot.detectedBoxesJson, []),
      selectionSource: snapshot.selectionSource,
      imageSize: {
        width: snapshot.imageWidth,
        height: snapshot.imageHeight,
      },
      embedding: {
        provider: snapshot.embeddingProvider,
        model: snapshot.embeddingModel,
        dimension: snapshot.embeddingDimension,
        vectorHash: snapshot.embeddingVectorHash,
      },
      cropImageRef: fromJson<Record<string, unknown>>(snapshot.cropImageRefJson, {}),
      raw: fromJson<Record<string, unknown>>(snapshot.rawJson, {}),
      createdAt: snapshot.createdAt.toISOString(),
    };
  }

  private async createEmbeddedSnapshot(input: {
    sessionId: string;
    asset: ImageAsset;
    selectedBox: NormalizedSubjectBox;
    detectedBoxes: NormalizedSubjectBox[];
    selectionSource: string;
    profile: ProductProfileResult | null;
    raw: Record<string, unknown>;
  }) {
    const crop = await this.cropAndEmbed(input.asset, input.selectedBox, input.profile);
    const metadata = this.asRecord(crop.raw.imageMetadata);
    const snapshot = await this.prisma.queryImagePreprocessSnapshot.create({
      data: {
        id: createId('query_pre'),
        sessionId: input.sessionId,
        assetId: input.asset.id,
        selectedBoxJson: toJsonString(input.selectedBox),
        detectedBoxesJson: toJsonString(input.detectedBoxes),
        selectionSource: input.selectionSource,
        status: 'ready',
        imageWidth: this.toInteger(metadata.width),
        imageHeight: this.toInteger(metadata.height),
        embeddingProvider: crop.embedding.provider,
        embeddingModel: crop.embedding.modelName,
        embeddingDimension: crop.embedding.dimension,
        embeddingVectorHash: crop.embedding.vectorHash,
        embeddingVectorJson: toJsonString(crop.embedding.vector),
        cropImageRefJson: toJsonString(crop.cropImageRef),
        rawJson: toJsonString({
          ...input.raw,
          crop: crop.raw,
        }),
      },
    });

    return {
      snapshot,
      formatted: this.formatSnapshot(snapshot),
      queryEmbedding: crop.embedding.vector,
      queryImageUrl: crop.queryImageUrl,
    };
  }

  private async cropAndEmbed(
    asset: ImageAsset,
    box: NormalizedSubjectBox,
    profile: ProductProfileResult | null,
  ): Promise<CropAndEmbedResult> {
    const signedUrl = await this.storage.getSignedReadUrl?.({
      bucketGroup: asset.bucketGroup,
      objectKey: asset.objectKey,
      expiresSeconds: 900,
    });
    if (!signedUrl || signedUrl.startsWith('mock://')) {
      throw new InternalServerErrorException('QUERY_IMAGE_SIGNED_URL_UNAVAILABLE');
    }

    const imageBuffer = await this.fetchImageBuffer(signedUrl);
    const image = sharp(imageBuffer, { failOn: 'none' });
    const metadata = await image.metadata();
    const width = metadata.width;
    const height = metadata.height;
    if (!width || !height) {
      throw new InternalServerErrorException('QUERY_IMAGE_DIMENSION_UNAVAILABLE');
    }

    const cropRegion = this.toSquareCropRegion(box, width, height);
    const cropBuffer = await sharp(imageBuffer, { failOn: 'none' })
      .extract(cropRegion)
      .resize({
        width: 512,
        height: 512,
        fit: 'contain',
        background: { r: 245, g: 245, b: 245, alpha: 1 },
      })
      .jpeg({ quality: 90 })
      .toBuffer();

    const stored = await this.storage.putImage({
      assetId: createId('query_crop_asset'),
      assetGroupId: asset.assetGroupId,
      variantType: 'demo_asset',
      content: cropBuffer,
      contentType: 'image/jpeg',
      originalFilename: 'query-subject-crop.jpg',
      objectKeyPrefix: 'embedding-inputs/queries',
    });
    const cropUrl = await this.readUrlForStoredRef(stored);

    const embedding = await this.embeddingProvider.embedImage({
      imageUrl: cropUrl,
      textHint: this.buildTextHint(profile),
      tags: {
        role: 'query',
        subjectSelection: box,
        preprocessStrategy: 'bbox_square_pad_512',
      },
    });

    return {
      embedding,
      queryImageUrl: cropUrl,
      cropImageRef: this.storedRefToJson(stored),
      raw: {
        strategy: 'bbox_square_pad_512',
        paddingRatio: this.paddingRatio(),
        imageMetadata: { width, height, format: metadata.format ?? null },
        cropRegionPx: cropRegion,
        selectedBoxNorm: box,
      },
    };
  }

  private async fetchImageBuffer(url: string) {
    const response = await fetch(url);
    if (!response.ok) {
      throw new InternalServerErrorException('QUERY_IMAGE_FETCH_FAILED');
    }
    return Buffer.from(await response.arrayBuffer());
  }

  private async readUrlForStoredRef(stored: StoredImageRef) {
    const signedUrl = await this.storage.getSignedReadUrl?.({
      bucketGroup: stored.bucketGroup,
      objectKey: stored.objectKey,
      expiresSeconds: 900,
    });
    const url = signedUrl && !signedUrl.startsWith('mock://') ? signedUrl : stored.publicUrl;
    if (!url) {
      throw new InternalServerErrorException('QUERY_IMAGE_CROP_URL_UNAVAILABLE');
    }
    return url;
  }

  private toSquareCropRegion(box: NormalizedSubjectBox, width: number, height: number) {
    const padding = this.paddingRatio();
    const rawLeft = box.x * width;
    const rawTop = box.y * height;
    const rawWidth = box.width * width;
    const rawHeight = box.height * height;
    const centerX = rawLeft + rawWidth / 2;
    const centerY = rawTop + rawHeight / 2;
    const side = Math.min(Math.max(rawWidth, rawHeight) * (1 + padding * 2), Math.max(width, height));
    const left = this.clamp(Math.round(centerX - side / 2), 0, width - 1);
    const top = this.clamp(Math.round(centerY - side / 2), 0, height - 1);
    const right = this.clamp(Math.round(centerX + side / 2), left + 1, width);
    const bottom = this.clamp(Math.round(centerY + side / 2), top + 1, height);
    return {
      left,
      top,
      width: Math.max(1, right - left),
      height: Math.max(1, bottom - top),
    };
  }

  private extractSubjectDetection(raw: Record<string, unknown>) {
    const direct = this.asRecord(raw.subjectDetection);
    if (Object.keys(direct).length > 0) {
      return {
      raw: direct,
      selectedBox: direct.selectedBox ?? direct.primaryBox ?? direct.bbox ?? direct.box,
      detectedBoxes: direct.detectedBoxes ?? direct.boxes ?? [],
      imageWidth: direct.imageWidth,
      imageHeight: direct.imageHeight,
      status: direct.status,
    };
    }

    const modelRaw = this.asRecord(raw.raw);
    const nested = this.asRecord(modelRaw.subjectDetection);
    return {
      raw: nested,
      selectedBox: nested.selectedBox ?? nested.primaryBox ?? nested.bbox ?? nested.box,
      detectedBoxes: nested.detectedBoxes ?? nested.boxes ?? [],
      imageWidth: nested.imageWidth,
      imageHeight: nested.imageHeight,
      status: nested.status,
    };
  }

  private normalizeDetectedBoxes(value: unknown) {
    if (!Array.isArray(value)) return [];
    return value
      .map((item) => this.normalizeBox(item))
      .filter((item): item is NormalizedSubjectBox => Boolean(item));
  }

  private normalizeBox(value: unknown): NormalizedSubjectBox | null {
    const record = this.asRecord(value);
    const x = this.toNumber(record.x ?? record.left);
    const y = this.toNumber(record.y ?? record.top);
    const width = this.toNumber(record.width ?? record.w);
    const height = this.toNumber(record.height ?? record.h);
    if (x === null || y === null || width === null || height === null) return null;
    if (width <= 0 || height <= 0) return null;
    const normalized = {
      x: this.clamp(x, 0, 1),
      y: this.clamp(y, 0, 1),
      width: this.clamp(width, 0.001, 1),
      height: this.clamp(height, 0.001, 1),
      confidence: this.toNumber(record.confidence) ?? null,
      label: typeof record.label === 'string' ? record.label : null,
    };
    if (normalized.x + normalized.width > 1) {
      normalized.width = Math.max(0.001, 1 - normalized.x);
    }
    if (normalized.y + normalized.height > 1) {
      normalized.height = Math.max(0.001, 1 - normalized.y);
    }
    if (normalized.width < 0.02 || normalized.height < 0.02) return null;
    return normalized;
  }

  private normalizeUserSelectionBox(value: unknown): NormalizedSubjectBox | null {
    const record = this.asRecord(value);
    const x = this.toNumber(record.x ?? record.left);
    const y = this.toNumber(record.y ?? record.top);
    const width = this.toNumber(record.width ?? record.w);
    const height = this.toNumber(record.height ?? record.h);
    if (x === null || y === null || width === null || height === null) return null;
    if (x < 0 || y < 0 || width <= 0 || height <= 0) return null;
    if (x > 1 || y > 1 || width > 1 || height > 1) return null;
    if (x + width > 1 || y + height > 1) return null;
    if (width < 0.02 || height < 0.02) return null;

    return {
      x,
      y,
      width,
      height,
      confidence: this.toNumber(record.confidence) ?? null,
      label: typeof record.label === 'string' ? record.label : null,
    };
  }

  private async safeImageMetadata(asset: ImageAsset) {
    try {
      const signedUrl = await this.storage.getSignedReadUrl?.({
        bucketGroup: asset.bucketGroup,
        objectKey: asset.objectKey,
        expiresSeconds: 900,
      });
      if (!signedUrl || signedUrl.startsWith('mock://')) return {};
      const buffer = await this.fetchImageBuffer(signedUrl);
      const metadata = await sharp(buffer, { failOn: 'none' }).metadata();
      return { width: metadata.width, height: metadata.height };
    } catch {
      return {};
    }
  }

  private buildTextHint(profile: ProductProfileResult | null) {
    if (!profile) return 'shoe product query image';
    return [
      profile.category,
      profile.brand,
      profile.modelLine,
      profile.colorFamily,
      profile.colorway,
      profile.shoeType,
      profile.color,
      ...profile.keywords,
    ]
      .filter(Boolean)
      .join(' ');
  }

  private storedRefToJson(stored: StoredImageRef) {
    return {
      provider: stored.provider,
      bucketGroup: stored.bucketGroup,
      bucketName: stored.bucketName ?? null,
      region: stored.region ?? null,
      objectKey: stored.objectKey,
      publicUrl: stored.publicUrl ?? null,
    };
  }

  private paddingRatio() {
    return Number(this.config.get<number>('queryImagePreprocess.paddingRatio') ?? 0.12);
  }

  private minConfidence() {
    return Number(this.config.get<number>('queryImagePreprocess.minConfidence') ?? 0.2);
  }

  private asRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  }

  private toNumber(value: unknown) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }

  private toInteger(value: unknown) {
    const number = this.toNumber(value);
    return number === null ? null : Math.round(number);
  }

  private toString(value: unknown) {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
  }

  private clamp(value: number, min: number, max: number) {
    return Math.min(max, Math.max(min, value));
  }
}
