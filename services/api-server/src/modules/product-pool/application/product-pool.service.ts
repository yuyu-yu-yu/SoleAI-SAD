import {
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';
import { readFile } from 'fs/promises';
import { createId } from '../../../common/utils/id';
import { toJsonString, toJsonArrayString } from '../../../common/utils/json';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { MODEL_ADAPTER, ModelAdapter, ProductTagResult } from '../../../adapters/model/model-adapter.interface';
import { MockModelAdapterService } from '../../../adapters/model/mock-model-adapter.service';
import { StorageAdapter } from '../../../adapters/storage/storage-adapter.interface';
import { OBJECT_STORAGE_ADAPTER } from '../../../adapters/storage/storage.constants';
import { HashEmbeddingProviderService } from './hash-embedding-provider.service';
import {
  ImportProductsDto,
  PRODUCT_PLATFORMS,
  PRODUCT_STOCK_STATUSES,
  ProductImportItemDto,
} from '../dto/import-products.dto';

interface ImageContent {
  buffer: Buffer;
  contentType: string;
  filename: string;
}

interface ConsensusResult {
  accepted: boolean;
  status: string;
  tag: ProductTagResult;
  conflict: Record<string, unknown>;
}

@Injectable()
export class ProductPoolService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(MODEL_ADAPTER)
    private readonly model: ModelAdapter,
    private readonly fallbackModel: MockModelAdapterService,
    @Inject(OBJECT_STORAGE_ADAPTER)
    private readonly storage: StorageAdapter,
    private readonly embeddingProvider: HashEmbeddingProviderService,
  ) {}

  async importProducts(dto: ImportProductsDto) {
    this.validateImportDto(dto);

    const batchId = createId('product_batch');
    await this.prisma.productImportBatch.create({
      data: {
        id: batchId,
        batchSource: dto.batchSource,
        status: 'processing',
        totalCount: dto.items.length,
        rawJson: toJsonString({ batchSource: dto.batchSource }),
      },
    });

    const importedProductIds: string[] = [];
    let succeededCount = 0;
    let failedCount = 0;

    for (const item of dto.items) {
      try {
        const productId = await this.importOneProduct(batchId, item);
        importedProductIds.push(productId);
        succeededCount += 1;
      } catch (error) {
        failedCount += 1;
        await this.prisma.productTagAudit.create({
          data: {
            id: createId('product_audit'),
            importBatchId: batchId,
            status: 'import_failed',
            conflictJson: toJsonString({
              title: item?.title ?? null,
              message: error instanceof Error ? error.message : 'UNKNOWN_IMPORT_ERROR',
            }),
          },
        });
      }
    }

    await this.prisma.productImportBatch.update({
      where: { id: batchId },
      data: {
        status: failedCount > 0 ? 'completed_with_errors' : 'completed',
        succeededCount,
        failedCount,
      },
    });

    return {
      batchId,
      batchSource: dto.batchSource,
      totalCount: dto.items.length,
      succeededCount,
      failedCount,
      importedProductIds,
    };
  }

  async getStats() {
    const [totalProducts, searchableProducts, embeddingCount, batches] = await Promise.all([
      this.prisma.product.count(),
      this.prisma.product.count({ where: { tagStatus: 'verified' } }),
      this.prisma.productImageEmbedding.count(),
      this.prisma.productImportBatch.findMany({
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
    ]);

    return {
      totalProducts,
      searchableProducts,
      embeddingCount,
      recentBatches: batches.map((batch) => ({
        batchId: batch.id,
        batchSource: batch.batchSource,
        status: batch.status,
        totalCount: batch.totalCount,
        succeededCount: batch.succeededCount,
        failedCount: batch.failedCount,
        createdAt: batch.createdAt.toISOString(),
      })),
    };
  }

  async listProducts() {
    const products = await this.prisma.product.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    return {
      items: products.map((product) => ({
        productId: product.id,
        platform: product.platform,
        title: product.title,
        price: { amount: product.priceAmount, currency: product.currency },
        stockStatus: product.stockStatus,
        shopName: product.shopName,
        shopType: product.shopType,
        productUrl: product.productUrl,
        imageUrl: product.imagePublicUrl ?? product.sourceImageUrl,
        tagStatus: product.tagStatus,
        brand: product.brand,
        category: product.category,
        modelLine: product.modelLine,
        colorFamily: product.colorFamily,
        colorway: product.colorway,
      })),
    };
  }

  private async importOneProduct(batchId: string, item: ProductImportItemDto) {
    this.validateItem(item);

    const imageContent = await this.loadImageContent(item);
    const productId = createId('product');
    const storedImage = imageContent
      ? await this.storage.putImage({
          assetId: createId('product_asset'),
          assetGroupId: batchId,
          variantType: 'demo_asset',
          content: imageContent.buffer,
          contentType: imageContent.contentType,
          originalFilename: imageContent.filename,
          objectKeyPrefix: 'products',
        })
      : null;
    const signedImageUrl = storedImage
      ? await this.storage.getSignedReadUrl?.({
          bucketGroup: storedImage.bucketGroup,
          objectKey: storedImage.objectKey,
          expiresSeconds: 900,
        })
      : null;

    const tagInput = {
      title: item.title,
      platform: item.platform,
      brandHint: item.brandHint,
      imageUrl: signedImageUrl ?? item.imageUrl ?? null,
      rawPayload: item.rawPayload,
    };
    const modelA = await this.safeTagProduct(tagInput);
    const modelB = await this.fallbackModel.tagProduct({
      title: item.title,
      platform: item.platform,
      brandHint: item.brandHint,
      imageUrl: item.imageUrl ?? null,
      rawPayload: item.rawPayload,
    });
    const consensus = this.buildConsensus(modelA, modelB);

    const product = await this.prisma.product.create({
      data: {
        id: productId,
        importBatchId: batchId,
        externalId: item.externalId,
        platform: item.platform,
        title: item.title,
        priceAmount: item.price,
        currency: item.currency,
        stockStatus: item.stockStatus,
        shopName: item.shopName,
        shopType: item.shopType,
        productUrl: item.productUrl,
        sourceImageUrl: item.imageUrl,
        imageBucketGroup: storedImage?.bucketGroup,
        imageObjectKey: storedImage?.objectKey,
        imagePublicUrl: storedImage?.publicUrl,
        tagStatus: consensus.accepted ? 'verified' : 'review_needed',
        brand: consensus.tag.brand,
        category: consensus.tag.category,
        modelLine: consensus.tag.modelLine,
        colorFamily: consensus.tag.colorFamily,
        colorway: consensus.tag.colorway,
        shoeType: consensus.tag.shoeType,
        keywordsJson: toJsonArrayString(consensus.tag.keywords),
        normalizedTagsJson: toJsonString({
          category: consensus.tag.category,
          brand: consensus.tag.brand,
          modelLine: consensus.tag.modelLine,
          colorFamily: consensus.tag.colorFamily,
          colorway: consensus.tag.colorway,
          shoeType: consensus.tag.shoeType,
        }),
        rawPayloadJson: toJsonString(item.rawPayload ?? {}),
        tagConfidence: consensus.tag.confidence,
      },
    });

    await this.prisma.productTagAudit.create({
      data: {
        id: createId('product_audit'),
        productId: product.id,
        importBatchId: batchId,
        status: consensus.status,
        modelAJson: toJsonString(modelA),
        modelBJson: toJsonString(modelB),
        consensusJson: toJsonString(consensus.tag),
        conflictJson: toJsonString(consensus.conflict),
      },
    });

    if (consensus.accepted) {
      const embedding = await this.embeddingProvider.embed({
        text: this.buildEmbeddingText({
          title: item.title,
          platform: item.platform,
          tag: consensus.tag,
        }),
        imageUrl: storedImage?.publicUrl ?? item.imageUrl ?? null,
        tags: {
          platform: item.platform,
          brand: consensus.tag.brand,
          modelLine: consensus.tag.modelLine,
          colorFamily: consensus.tag.colorFamily,
          colorway: consensus.tag.colorway,
        },
      });

      await this.prisma.productImageEmbedding.create({
        data: {
          id: createId('product_emb'),
          productId: product.id,
          provider: embedding.provider,
          modelName: embedding.modelName,
          dimension: embedding.dimension,
          vectorJson: JSON.stringify(embedding.vector),
          vectorHash: embedding.vectorHash,
        },
      });
    }

    return product.id;
  }

  private validateImportDto(dto: ImportProductsDto) {
    if (!dto || typeof dto !== 'object') {
      throw new BadRequestException('PRODUCT_IMPORT_BODY_REQUIRED');
    }
    if (!dto.batchSource || typeof dto.batchSource !== 'string') {
      throw new BadRequestException('PRODUCT_IMPORT_BATCH_SOURCE_REQUIRED');
    }
    if (!Array.isArray(dto.items) || dto.items.length === 0) {
      throw new BadRequestException('PRODUCT_IMPORT_ITEMS_REQUIRED');
    }
  }

  private validateItem(item: ProductImportItemDto) {
    if (!item || typeof item !== 'object') {
      throw new BadRequestException('PRODUCT_IMPORT_ITEM_REQUIRED');
    }

    const requiredStrings: Array<keyof ProductImportItemDto> = [
      'platform',
      'title',
      'price',
      'currency',
      'stockStatus',
      'productUrl',
    ];
    for (const key of requiredStrings) {
      if (typeof item[key] !== 'string' || String(item[key]).trim().length === 0) {
        throw new BadRequestException(`PRODUCT_IMPORT_${String(key).toUpperCase()}_REQUIRED`);
      }
    }

    if (!PRODUCT_PLATFORMS.includes(item.platform)) {
      throw new BadRequestException('PRODUCT_IMPORT_PLATFORM_UNSUPPORTED');
    }
    if (!PRODUCT_STOCK_STATUSES.includes(item.stockStatus)) {
      throw new BadRequestException('PRODUCT_IMPORT_STOCK_STATUS_UNSUPPORTED');
    }
    if (!item.imageUrl && !item.localImagePath && !item.imageDataBase64) {
      throw new BadRequestException('PRODUCT_IMPORT_IMAGE_REQUIRED');
    }
  }

  private async loadImageContent(item: ProductImportItemDto): Promise<ImageContent | null> {
    if (item.imageDataBase64) {
      return {
        buffer: Buffer.from(item.imageDataBase64, 'base64'),
        contentType: item.imageContentType ?? 'image/jpeg',
        filename: `${item.externalId ?? 'product'}.jpg`,
      };
    }

    if (item.localImagePath) {
      return {
        buffer: await readFile(item.localImagePath),
        contentType: item.imageContentType ?? 'image/jpeg',
        filename: item.localImagePath.split(/[\\/]/).pop() ?? 'product.jpg',
      };
    }

    if (!item.imageUrl) return null;

    try {
      const response = await fetch(item.imageUrl);
      if (!response.ok) return null;
      const arrayBuffer = await response.arrayBuffer();
      return {
        buffer: Buffer.from(arrayBuffer),
        contentType: response.headers.get('content-type') ?? item.imageContentType ?? 'image/jpeg',
        filename: `${item.externalId ?? 'product'}.jpg`,
      };
    } catch {
      return null;
    }
  }

  private buildConsensus(modelA: ProductTagResult, modelB: ProductTagResult): ConsensusResult {
    const conflict: Record<string, unknown> = {};
    const brandConflict = this.hasConflict(modelA.brand, modelB.brand);
    const modelLineConflict = this.hasConflict(modelA.modelLine, modelB.modelLine);

    if (brandConflict) conflict.brand = { modelA: modelA.brand, modelB: modelB.brand };
    if (modelLineConflict) conflict.modelLine = { modelA: modelA.modelLine, modelB: modelB.modelLine };

    const accepted = !brandConflict && !modelLineConflict;
    const tag = {
      category: modelA.category ?? modelB.category ?? 'running_shoes',
      brand: modelA.brand ?? modelB.brand,
      modelLine: modelA.modelLine ?? modelB.modelLine,
      colorFamily: modelA.colorFamily ?? modelB.colorFamily,
      colorway: modelA.colorway ?? modelB.colorway,
      shoeType: modelA.shoeType ?? modelB.shoeType,
      keywords: [...new Set([...modelA.keywords, ...modelB.keywords])],
      confidence: Number(Math.max(modelA.confidence, modelB.confidence).toFixed(3)),
      raw: {
        consensusSource: 'vision_model_plus_deterministic_parser',
      },
    };

    return {
      accepted,
      status: accepted ? 'accepted' : 'conflict',
      tag,
      conflict,
    };
  }

  private async safeTagProduct(input: {
    title: string;
    platform: string;
    brandHint?: string;
    imageUrl?: string | null;
    rawPayload?: Record<string, unknown>;
  }) {
    try {
      return await this.model.tagProduct(input);
    } catch (error) {
      const fallback = await this.fallbackModel.tagProduct(input);
      return {
        ...fallback,
        raw: {
          ...fallback.raw,
          modelAFallbackReason: error instanceof Error ? error.message : 'MODEL_TAGGING_FAILED',
        },
      };
    }
  }

  private hasConflict(left?: string | null, right?: string | null) {
    if (!left || !right) return false;
    return left.trim().toLowerCase() !== right.trim().toLowerCase();
  }

  private buildEmbeddingText(input: {
    title: string;
    platform: string;
    tag: ProductTagResult;
  }) {
    return [
      input.title,
      input.platform,
      input.tag.category,
      input.tag.brand,
      input.tag.modelLine,
      input.tag.colorFamily,
      input.tag.colorway,
      input.tag.shoeType,
      ...input.tag.keywords,
    ]
      .filter(Boolean)
      .join(' ');
  }
}
