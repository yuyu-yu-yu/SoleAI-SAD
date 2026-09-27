import {
  BadRequestException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { readFile } from 'fs/promises';
import { createId } from '../../../common/utils/id';
import { fromJson, toJsonString, toJsonArrayString } from '../../../common/utils/json';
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

type ProductPoolV2Product = Record<string, unknown>;

interface ProductPoolV2Payload {
  schemaVersion?: string;
  batchSource?: string;
  capturedAt?: string;
  filters?: Record<string, unknown>;
  products?: ProductPoolV2Product[];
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

  async importProducts(payload: unknown) {
    const dto = this.normalizeImportPayload(payload);
    this.validateImportDto(dto);

    const batchId = createId('product_batch');
    await this.prisma.productImportBatch.create({
      data: {
        id: batchId,
        batchSource: dto.batchSource,
        status: 'processing',
        totalCount: dto.items.length,
        rawJson: toJsonString({
          batchSource: dto.batchSource,
          normalizedFrom: this.getPayloadSchemaVersion(payload),
        }),
      },
    });

    const importedProductIds: string[] = [];
    let succeededCount = 0;
    let failedCount = 0;
    let createdCount = 0;
    let updatedCount = 0;

    for (const item of dto.items) {
      try {
        const result = await this.importOneProduct(batchId, item);
        importedProductIds.push(result.productId);
        if (result.action === 'updated') updatedCount += 1;
        else createdCount += 1;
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
      createdCount,
      updatedCount,
      duplicateStrategy: 'upsert_by_platform_externalId',
      importedProductIds,
    };
  }

  async getStats() {
    const [totalProducts, searchableProducts, embeddingCount, batches, byPlatform, byTagStatus] = await Promise.all([
      this.prisma.product.count(),
      this.prisma.product.count({ where: { tagStatus: 'verified' } }),
      this.prisma.productImageEmbedding.count(),
      this.prisma.productImportBatch.findMany({
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
      this.prisma.product.groupBy({
        by: ['platform'],
        _count: { _all: true },
        orderBy: { platform: 'asc' },
      }),
      this.prisma.product.groupBy({
        by: ['tagStatus'],
        _count: { _all: true },
        orderBy: { tagStatus: 'asc' },
      }),
    ]);

    return {
      totalProducts,
      searchableProducts,
      embeddingCount,
      byPlatform: byPlatform.map((item) => ({
        platform: item.platform,
        count: item._count._all,
      })),
      byTagStatus: byTagStatus.map((item) => ({
        tagStatus: item.tagStatus,
        count: item._count._all,
      })),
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
        externalId: product.externalId,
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
        normalizedAttributes: this.buildProductAttributeView(product.rawPayloadJson),
      })),
    };
  }

  private async importOneProduct(batchId: string, item: ProductImportItemDto) {
    this.validateItem(item);

    const existingProduct = item.externalId
      ? await this.prisma.product.findFirst({
          where: { platform: item.platform, externalId: item.externalId },
        })
      : null;
    const imageContent = await this.loadImageContent(item);
    const productId = existingProduct?.id ?? createId('product');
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

    const productData = {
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
        sourceImageUrl: this.resolveSourceImageUrl(item),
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
    };

    if (existingProduct) {
      await this.prisma.productImageEmbedding.deleteMany({ where: { productId: existingProduct.id } });
    }

    const product = existingProduct
      ? await this.prisma.product.update({
          where: { id: existingProduct.id },
          data: productData,
        })
      : await this.prisma.product.create({
          data: {
            id: productId,
            ...productData,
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

    return {
      productId: product.id,
      action: existingProduct ? 'updated' as const : 'created' as const,
    };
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

  private normalizeImportPayload(payload: unknown): ImportProductsDto {
    if (!this.isRecord(payload)) {
      throw new BadRequestException('PRODUCT_IMPORT_BODY_REQUIRED');
    }

    if (Array.isArray(payload.items)) {
      return {
        batchSource: this.toNonEmptyString(payload.batchSource) ?? 'product_pool_import',
        items: payload.items as ProductImportItemDto[],
      };
    }

    if (Array.isArray(payload.products)) {
      const v2Payload = payload as ProductPoolV2Payload;
      const products = v2Payload.products ?? [];
      return {
        batchSource:
          this.toNonEmptyString(v2Payload.batchSource) ??
          this.toNonEmptyString(v2Payload.schemaVersion) ??
          'product_pool_v2_import',
        items: products.map((product, index) =>
          this.normalizeProductPoolV2Product(product, index, v2Payload),
        ),
      };
    }

    throw new BadRequestException('PRODUCT_IMPORT_ITEMS_REQUIRED');
  }

  private normalizeProductPoolV2Product(
    product: ProductPoolV2Product,
    index: number,
    payload: ProductPoolV2Payload,
  ): ProductImportItemDto {
    const source = this.asRecord(product.source);
    const listing = this.asRecord(product.listing);
    const shop = this.asRecord(product.shop);
    const media = this.asRecord(product.media);
    const attributes = this.asRecord(product.attributes);
    const raw = this.asRecord(product.raw);
    const imageRef =
      this.toNonEmptyString(media.mainImageUrl) ??
      this.toNonEmptyString(listing.mainImageUrl);
    const dataImage = imageRef ? this.parseDataUrl(imageRef) : null;
    const externalId =
      this.toNonEmptyString(source.externalId) ??
      this.toNonEmptyString(source.productId) ??
      `product-${index + 1}`;

    const normalized: ProductImportItemDto = {
      externalId,
      platform: this.normalizePlatform(source.platform),
      title:
        this.toNonEmptyString(listing.title) ??
        this.toNonEmptyString(attributes.modelLine) ??
        externalId,
      price: this.toNonEmptyString(listing.mainPrice) ?? '0',
      currency: 'CNY',
      stockStatus: this.normalizeStockStatus(this.toNonEmptyString(listing.stockStatus)),
      shopName: this.toNonEmptyString(shop.name) ?? undefined,
      shopType: this.toNonEmptyString(shop.type) ?? undefined,
      productUrl:
        this.toNonEmptyString(source.productUrl) ??
        this.toNonEmptyString(source.searchUrl) ??
        `https://example.com/products/${encodeURIComponent(externalId)}`,
      brandHint: this.toNonEmptyString(attributes.brand) ?? undefined,
      rawPayload: {
        schemaVersion: payload.schemaVersion ?? null,
        capturedAt: payload.capturedAt ?? null,
        source,
        listing,
        shop,
        fulfillment: this.asRecord(product.fulfillment),
        media,
        skuOptions: this.asRecord(product.skuOptions),
        skuMatrix: this.asRecord(product.skuMatrix),
        attributes,
        raw,
      },
    };

    if (dataImage) {
      normalized.imageDataBase64 = dataImage.base64;
      normalized.imageContentType = dataImage.contentType;
    } else if (imageRef) {
      normalized.imageUrl = imageRef;
    }

    return normalized;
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

    const dataImage = this.parseDataUrl(item.imageUrl);
    if (dataImage) {
      return {
        buffer: Buffer.from(dataImage.base64, 'base64'),
        contentType: dataImage.contentType,
        filename: `${item.externalId ?? 'product'}.jpg`,
      };
    }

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

  private resolveSourceImageUrl(item: ProductImportItemDto) {
    if (item.imageUrl) return item.imageUrl;
    if (item.imageDataBase64) {
      return `data:${item.imageContentType ?? 'image/jpeg'};base64,${item.imageDataBase64}`;
    }
    return null;
  }

  private buildProductAttributeView(rawPayloadJson: string) {
    const rawPayload = this.asRecord(fromJson<Record<string, unknown>>(rawPayloadJson, {}));
    const attributes = this.asRecord(rawPayload.attributes);
    const shop = this.asRecord(rawPayload.shop);
    const ratings = this.asRecord(shop.ratings);
    const fulfillment = this.asRecord(rawPayload.fulfillment);
    return {
      brand: this.toNonEmptyString(attributes.brand),
      modelLine: this.toNonEmptyString(attributes.modelLine),
      shoeType: this.toNonEmptyString(attributes.shoeType),
      upperMaterial: this.toNonEmptyString(attributes.upperMaterial),
      soleMaterial: this.toNonEmptyString(attributes.soleMaterial),
      availableSizes: Array.isArray(attributes.availableSizes) ? attributes.availableSizes : [],
      colorOptions: Array.isArray(attributes.colorOptions) ? attributes.colorOptions : [],
      ratingOverall: this.toOptionalNumber(ratings.overall),
      deliveryTimeText: this.toNonEmptyString(fulfillment.deliveryTimeText),
    };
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

  private normalizePlatform(value: unknown): ProductImportItemDto['platform'] {
    const platform = this.toNonEmptyString(value)?.toLowerCase();
    if (platform && PRODUCT_PLATFORMS.includes(platform as ProductImportItemDto['platform'])) {
      return platform as ProductImportItemDto['platform'];
    }
    return 'manual';
  }

  private normalizeStockStatus(value: string | null): ProductImportItemDto['stockStatus'] {
    if (value === 'in_stock' || value === 'out_of_stock') return value;
    return 'unknown';
  }

  private parseDataUrl(value: string) {
    const match = value.match(/^data:([^;,]+);base64,(.+)$/);
    if (!match) return null;
    return {
      contentType: match[1] ?? 'image/jpeg',
      base64: match[2] ?? '',
    };
  }

  private getPayloadSchemaVersion(payload: unknown) {
    if (!this.isRecord(payload)) return null;
    return (
      this.toNonEmptyString(payload.schemaVersion) ??
      (Array.isArray(payload.items) ? 'product_import_items.v1' : null)
    );
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private asRecord(value: unknown): Record<string, unknown> {
    return this.isRecord(value) ? value : {};
  }

  private toOptionalNumber(value: unknown) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }

  private toNonEmptyString(value: unknown) {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
  }
}
