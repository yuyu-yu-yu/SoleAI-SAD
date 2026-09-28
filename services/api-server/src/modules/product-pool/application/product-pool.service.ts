import {
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, Product } from '@prisma/client';
import { readFile } from 'fs/promises';
import { createId } from '../../../common/utils/id';
import { fromJson, toJsonString, toJsonArrayString } from '../../../common/utils/json';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { MODEL_ADAPTER, ModelAdapter, ProductTagResult } from '../../../adapters/model/model-adapter.interface';
import { StorageAdapter } from '../../../adapters/storage/storage-adapter.interface';
import { OBJECT_STORAGE_ADAPTER } from '../../../adapters/storage/storage.constants';
import { EMBEDDING_PROVIDER } from './embedding.constants';
import { EmbeddingProvider, EmbeddingResult } from './embedding-provider.interface';
import { AnnSearchService } from './ann-search.service';
import {
  IMAGE_EMBEDDING_PREPROCESSOR,
  ImageEmbeddingPreprocessResult,
  ImageEmbeddingPreprocessor,
  ImageEmbeddingRole,
} from './image-embedding-preprocessor.interface';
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

interface EmbeddingWithPreprocess extends EmbeddingResult {
  preprocess: ImageEmbeddingPreprocessResult;
}

interface ListProductsInput {
  limit?: number;
  offset?: number;
  platform?: string;
  tagStatus?: string;
  batchId?: string;
  brand?: string;
  keyword?: string;
  hasEmbedding?: boolean;
}

interface ListBatchesInput {
  limit?: number;
  offset?: number;
  batchSource?: string;
  status?: string;
}

@Injectable()
export class ProductPoolService implements OnApplicationBootstrap {
  private readonly runningImportBatches = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly annSearch: AnnSearchService,
    @Inject(MODEL_ADAPTER)
    private readonly model: ModelAdapter,
    @Inject(OBJECT_STORAGE_ADAPTER)
    private readonly storage: StorageAdapter,
    @Inject(EMBEDDING_PROVIDER)
    private readonly embeddingProvider: EmbeddingProvider,
    @Inject(IMAGE_EMBEDDING_PREPROCESSOR)
    private readonly imagePreprocessor: ImageEmbeddingPreprocessor,
  ) {}

  onApplicationBootstrap() {
    setTimeout(() => {
      void this.resumePendingImportBatches();
    }, 0);
  }

  async importProducts(dto: ImportProductsDto) {
    this.validateImportDto(dto);

    const batchId = createId('product_batch');
    await this.prisma.productImportBatch.create({
      data: {
        id: batchId,
        batchSource: dto.batchSource,
        status: 'queued',
        totalCount: dto.items.length,
        rawJson: toJsonString({
          schemaVersion: 'product_import_async_v1',
          batchSource: dto.batchSource,
          items: dto.items,
          acceptedAt: new Date().toISOString(),
          progress: {
            succeededCount: 0,
            failedCount: 0,
            createdCount: 0,
            updatedCount: 0,
          },
        }),
      },
    });

    this.scheduleImportBatch(batchId);

    return {
      batchId,
      batchSource: dto.batchSource,
      totalCount: dto.items.length,
      status: 'queued',
      accepted: true,
      mode: 'async',
      pollPath: `/api/v1/product-pool/batches/${batchId}`,
      duplicateStrategy: 'upsert_by_platform_externalId',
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

  async diagnoseAnn(input: {
    assetId?: string;
    imageUrl?: string;
    textHint?: string;
    topK?: number;
    minScore?: number;
  }) {
    this.assertRealEmbeddingProvider();

    const imageUrl = await this.resolveDiagnosticImageUrl(input);
    const topK = this.clampPositiveInteger(input.topK, this.config.get<number>('ann.topK') ?? 50, 100);
    const minScore = typeof input.minScore === 'number'
      ? input.minScore
      : this.config.get<number>('ann.minScore') ?? 0.68;
    const embedding = await this.embeddingProvider.embedImage({
      imageUrl,
      textHint: input.textHint ?? 'shoe product similarity diagnostic',
      tags: {
        diagnostic: true,
        assetId: input.assetId ?? null,
        imageUrl: input.imageUrl ?? null,
      },
    });
    const annResults = await this.annSearch.search({
      queryVector: embedding.vector,
      topK,
      minScore,
    });
    const productIds = [...new Set(annResults.map((result) => result.productId))];
    const products = productIds.length > 0
      ? await this.prisma.product.findMany({
          where: { id: { in: productIds } },
          select: {
            id: true,
            platform: true,
            title: true,
            priceAmount: true,
            shopName: true,
            brand: true,
            modelLine: true,
            colorFamily: true,
          },
        })
      : [];
    const productsById = new Map(products.map((product) => [product.id, product]));
    const embeddingGroups = await this.getEmbeddingGroups();

    return {
      queryEmbedding: {
        provider: embedding.provider,
        modelName: embedding.modelName,
        dimension: embedding.dimension,
        vectorHash: embedding.vectorHash,
      },
      ann: {
        provider: this.config.get<string>('ann.provider') ?? 'sqlite_vec',
        topK,
        minScore,
        returnedCount: annResults.length,
        passedMinScoreCount: annResults.filter((result) => result.passedMinScore).length,
        maxScore: annResults[0]?.score ?? 0,
        maxRawScore: annResults[0]?.rawScore ?? 0,
        embeddingGroups,
        topResults: annResults.map((result) => {
          const product = productsById.get(result.productId);
          return {
            productId: result.productId,
            styleId: result.styleId,
            title: product?.title ?? null,
            platform: product?.platform ?? null,
            priceAmount: product?.priceAmount ?? null,
            shopName: product?.shopName ?? null,
            brand: product?.brand ?? null,
            modelLine: product?.modelLine ?? null,
            colorFamily: product?.colorFamily ?? null,
            imageRole: result.imageRole,
            score: result.score,
            rawScore: result.rawScore,
            passedMinScore: result.passedMinScore,
            embeddingId: result.embeddingId,
            embeddingProvider: result.embeddingProvider,
          };
        }),
      },
    };
  }

  async listImportBatches(input: ListBatchesInput = {}) {
    const limit = this.clampPositiveInteger(input.limit, 50, 100);
    const offset = this.clampNonNegativeInteger(input.offset, 0);
    const where = {
      ...(this.cleanOptionalString(input.batchSource)
        ? { batchSource: this.cleanOptionalString(input.batchSource) as string }
        : {}),
      ...(this.cleanOptionalString(input.status)
        ? { status: this.cleanOptionalString(input.status) as string }
        : {}),
    };

    const [total, batches] = await Promise.all([
      this.prisma.productImportBatch.count({ where }),
      this.prisma.productImportBatch.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: offset,
        take: limit,
      }),
    ]);

    const items = await Promise.all(
      batches.map(async (batch) => this.buildBatchSummary(batch)),
    );

    return {
      total,
      limit,
      offset,
      items,
    };
  }

  async getImportBatch(batchId: string, options: { productLimit?: number } = {}) {
    const batch = await this.prisma.productImportBatch.findUnique({
      where: { id: batchId },
    });
    if (!batch) throw new NotFoundException('PRODUCT_IMPORT_BATCH_NOT_FOUND');

    const productLimit = this.clampPositiveInteger(options.productLimit, 50, 200);
    const [summary, auditStatusRows, products] = await Promise.all([
      this.buildBatchSummary(batch),
      this.prisma.productTagAudit.groupBy({
        by: ['status'],
        where: { importBatchId: batch.id },
        _count: { status: true },
      }),
      this.prisma.product.findMany({
        where: { importBatchId: batch.id },
        orderBy: { createdAt: 'desc' },
        take: productLimit,
        include: {
          _count: { select: { embeddings: true, tagAudits: true } },
        },
      }),
    ]);

    return {
      ...summary,
      raw: this.summarizeBatchRaw(batch.rawJson),
      auditStatusCounts: auditStatusRows.map((row) => ({
        status: row.status,
        count: row._count.status,
      })),
      products: products.map((product) => this.formatProductListItem(product)),
    };
  }

  async retryImportBatch(batchId: string) {
    const batch = await this.prisma.productImportBatch.findUnique({
      where: { id: batchId },
    });
    if (!batch) throw new NotFoundException('PRODUCT_IMPORT_BATCH_NOT_FOUND');
    const raw = fromJson<Record<string, unknown>>(batch.rawJson, {});
    if (!Array.isArray(raw.items) || raw.items.length === 0) {
      throw new BadRequestException('PRODUCT_IMPORT_BATCH_ITEMS_NOT_AVAILABLE');
    }

    await this.prisma.productImportBatch.update({
      where: { id: batchId },
      data: {
        status: 'queued',
        succeededCount: 0,
        failedCount: 0,
        rawJson: toJsonString({
          ...raw,
          retriedAt: new Date().toISOString(),
          progress: {
            succeededCount: 0,
            failedCount: 0,
            createdCount: 0,
            updatedCount: 0,
          },
        }),
      },
    });
    this.scheduleImportBatch(batchId);

    return {
      batchId,
      batchSource: batch.batchSource,
      totalCount: batch.totalCount,
      status: 'queued',
      accepted: true,
      mode: 'async_retry',
      pollPath: `/api/v1/product-pool/batches/${batchId}`,
    };
  }

  async listProducts(input: ListProductsInput = {}) {
    const limit = this.clampPositiveInteger(input.limit, 100, 200);
    const offset = this.clampNonNegativeInteger(input.offset, 0);
    const where = this.buildProductWhere(input);

    const [total, products] = await Promise.all([
      this.prisma.product.count({ where }),
      this.prisma.product.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: offset,
        take: limit,
        include: {
          _count: { select: { embeddings: true, tagAudits: true } },
        },
      }),
    ]);

    return {
      total,
      limit,
      offset,
      items: products.map((product) => this.formatProductListItem(product)),
    };
  }

  async getProduct(productId: string) {
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      include: {
        importBatch: true,
        embeddings: {
          orderBy: { createdAt: 'desc' },
        },
        tagAudits: {
          orderBy: { createdAt: 'desc' },
          take: 30,
        },
      },
    });
    if (!product) throw new NotFoundException('PRODUCT_NOT_FOUND');

    return {
      ...this.formatProductListItem({
        ...product,
        _count: {
          embeddings: product.embeddings.length,
          tagAudits: product.tagAudits.length,
        },
      }),
      externalId: product.externalId,
      importBatch: product.importBatch
        ? {
            batchId: product.importBatch.id,
            batchSource: product.importBatch.batchSource,
            status: product.importBatch.status,
            createdAt: product.importBatch.createdAt.toISOString(),
          }
        : null,
      normalizedTags: fromJson<Record<string, unknown>>(
        product.normalizedTagsJson,
        {},
      ),
      keywords: fromJson<string[]>(product.keywordsJson, []),
      rawPayload: fromJson<Record<string, unknown>>(product.rawPayloadJson, {}),
      embeddings: product.embeddings.map((embedding) => ({
        embeddingId: embedding.id,
        styleId: embedding.styleId,
        imageRole: embedding.imageRole,
        sourceImageUrl: embedding.sourceImageUrl,
        imageBucketGroup: embedding.imageBucketGroup,
        imageObjectKey: embedding.imageObjectKey,
        provider: embedding.provider,
        modelName: embedding.modelName,
        dimension: embedding.dimension,
        vectorHash: embedding.vectorHash,
        qualityScore: embedding.qualityScore,
        preprocess: fromJson<Record<string, unknown>>(embedding.preprocessJson, {}),
        createdAt: embedding.createdAt.toISOString(),
      })),
      tagAudits: product.tagAudits.map((audit) => ({
        auditId: audit.id,
        status: audit.status,
        modelA: fromJson<Record<string, unknown>>(audit.modelAJson, {}),
        modelB: fromJson<Record<string, unknown>>(audit.modelBJson, {}),
        consensus: fromJson<Record<string, unknown>>(audit.consensusJson, {}),
        conflict: fromJson<Record<string, unknown>>(audit.conflictJson, {}),
        createdAt: audit.createdAt.toISOString(),
      })),
    };
  }

  async updateProduct(productId: string, body: Record<string, unknown>) {
    const existing = await this.prisma.product.findUnique({
      where: { id: productId },
      select: { id: true },
    });
    if (!existing) throw new NotFoundException('PRODUCT_NOT_FOUND');

    const data = this.buildProductUpdateData(body);
    if (Object.keys(data).length === 0) {
      throw new BadRequestException('PRODUCT_UPDATE_FIELDS_REQUIRED');
    }

    await this.prisma.product.update({
      where: { id: productId },
      data,
    });
    await this.prisma.productTagAudit.create({
      data: {
        id: createId('product_audit'),
        productId,
        status: 'manual_product_update',
        conflictJson: toJsonString({
          updatedFields: Object.keys(data),
        }),
      },
    });

    return this.getProduct(productId);
  }

  async deleteProducts(input: {
    productIds?: string[];
    batchId?: string;
    dryRun?: boolean;
  }) {
    const productIds = Array.isArray(input.productIds)
      ? input.productIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
    const batchId = this.cleanOptionalString(input.batchId);
    if (productIds.length === 0 && !batchId) {
      throw new BadRequestException('PRODUCT_DELETE_TARGET_REQUIRED');
    }

    const products = await this.prisma.product.findMany({
      where: {
        ...(productIds.length > 0 ? { id: { in: productIds } } : {}),
        ...(batchId ? { importBatchId: batchId } : {}),
      },
      select: { id: true, title: true, platform: true },
    });
    const ids = products.map((product) => product.id);
    const [embeddingCount, auditCount] = await Promise.all([
      ids.length > 0
        ? this.prisma.productImageEmbedding.count({ where: { productId: { in: ids } } })
        : Promise.resolve(0),
      ids.length > 0
        ? this.prisma.productTagAudit.count({ where: { productId: { in: ids } } })
        : Promise.resolve(0),
    ]);

    if (input.dryRun) {
      return {
        dryRun: true,
        productCount: ids.length,
        embeddingCount,
        auditCount,
        products,
      };
    }

    await this.prisma.$transaction(async (tx) => {
      if (ids.length === 0) return;
      await tx.productImageEmbedding.deleteMany({
        where: { productId: { in: ids } },
      });
      await tx.productTagAudit.deleteMany({
        where: { productId: { in: ids } },
      });
      await tx.product.deleteMany({
        where: { id: { in: ids } },
      });
    });

    return {
      dryRun: false,
      deletedProductCount: ids.length,
      deletedEmbeddingCount: embeddingCount,
      deletedAuditCount: auditCount,
      products,
    };
  }

  async deleteImportBatch(input: { batchId?: string; batchSource?: string; dryRun?: boolean }) {
    const batchId = this.cleanOptionalString(input.batchId);
    const batchSource = this.cleanOptionalString(input.batchSource);
    if (!batchId && !batchSource) {
      throw new BadRequestException('PRODUCT_IMPORT_BATCH_IDENTIFIER_REQUIRED');
    }

    const batches = await this.prisma.productImportBatch.findMany({
      where: {
        ...(batchId ? { id: batchId } : {}),
        ...(batchSource ? { batchSource } : {}),
      },
      select: { id: true, batchSource: true },
    });
    const batchIds = batches.map((batch) => batch.id);
    const products = batchIds.length > 0
      ? await this.prisma.product.findMany({
          where: { importBatchId: { in: batchIds } },
          select: { id: true },
        })
      : [];
    const productIds = products.map((product) => product.id);

    const [embeddingCount, productAuditCount, batchAuditCount] = await Promise.all([
      productIds.length > 0
        ? this.prisma.productImageEmbedding.count({
            where: { productId: { in: productIds } },
          })
        : Promise.resolve(0),
      productIds.length > 0
        ? this.prisma.productTagAudit.count({
            where: { productId: { in: productIds } },
          })
        : Promise.resolve(0),
      batchIds.length > 0
        ? this.prisma.productTagAudit.count({
            where: { importBatchId: { in: batchIds } },
          })
        : Promise.resolve(0),
    ]);

    if (input.dryRun) {
      return {
        dryRun: true,
        batchCount: batchIds.length,
        productCount: productIds.length,
        embeddingCount,
        auditCount: productAuditCount + batchAuditCount,
        batches,
      };
    }

    await this.prisma.$transaction(async (tx) => {
      if (productIds.length > 0) {
        await tx.productImageEmbedding.deleteMany({
          where: { productId: { in: productIds } },
        });
        await tx.productTagAudit.deleteMany({
          where: { productId: { in: productIds } },
        });
      }
      if (batchIds.length > 0) {
        await tx.productTagAudit.deleteMany({
          where: { importBatchId: { in: batchIds } },
        });
        await tx.product.deleteMany({
          where: { importBatchId: { in: batchIds } },
        });
        await tx.productImportBatch.deleteMany({
          where: { id: { in: batchIds } },
        });
      }
    });

    return {
      dryRun: false,
      deletedBatchCount: batchIds.length,
      deletedProductCount: productIds.length,
      deletedEmbeddingCount: embeddingCount,
      deletedAuditCount: productAuditCount + batchAuditCount,
      batches,
    };
  }

  async rebuildEmbeddings(options?: { limit?: number }) {
    this.assertRealEmbeddingProvider();

    const products = await this.prisma.product.findMany({
      where: { tagStatus: 'verified' },
      orderBy: { createdAt: 'asc' },
      take: options?.limit,
    });

    if (options?.limit) {
      await this.prisma.productImageEmbedding.deleteMany({
        where: { productId: { in: products.map((product) => product.id) } },
      });
    } else {
      await this.prisma.productImageEmbedding.deleteMany({});
    }

    let succeededCount = 0;
    let failedCount = 0;
    const failures: Array<{ productId: string; title: string; message: string }> = [];
    const providerInfo: {
      provider: string | null;
      modelName: string | null;
      dimension: number | null;
    } = {
      provider: null,
      modelName: null,
      dimension: null,
    };

    for (const product of products) {
      try {
        const results = await this.createEmbeddingsForExistingProduct(product);
        const first = results[0];
        if (first) {
          providerInfo.provider ??= first.provider;
          providerInfo.modelName ??= first.modelName ?? null;
          providerInfo.dimension ??= first.dimension;
        }
        succeededCount += 1;
      } catch (error) {
        failedCount += 1;
        failures.push({
          productId: product.id,
          title: product.title,
          message: error instanceof Error ? error.message : 'PRODUCT_EMBEDDING_REBUILD_FAILED',
        });
        await this.prisma.productTagAudit.create({
          data: {
            id: createId('product_audit'),
            productId: product.id,
            status: 'embedding_rebuild_failed',
            conflictJson: toJsonString({
              message: error instanceof Error ? error.message : 'PRODUCT_EMBEDDING_REBUILD_FAILED',
            }),
          },
        });
      }
    }

    return {
      totalProducts: products.length,
      succeededCount,
      failedCount,
      failures,
      provider: providerInfo.provider ?? this.config.get<string>('embedding.provider') ?? null,
      modelName: providerInfo.modelName ?? this.config.get<string>('embedding.modelName') ?? null,
      dimension: providerInfo.dimension ?? this.config.get<number>('embedding.dimension') ?? null,
    };
  }

  private scheduleImportBatch(batchId: string) {
    if (this.runningImportBatches.has(batchId)) return;
    this.runningImportBatches.add(batchId);
    setImmediate(() => {
      void this.processImportBatch(batchId).finally(() => {
        this.runningImportBatches.delete(batchId);
      });
    });
  }

  private async resumePendingImportBatches() {
    const batches = await this.prisma.productImportBatch.findMany({
      where: { status: { in: ['queued', 'processing'] } },
      orderBy: { createdAt: 'asc' },
      take: this.config.get<number>('productPool.resumeImportBatchLimit') ?? 5,
    });
    for (const batch of batches) {
      this.scheduleImportBatch(batch.id);
    }
  }

  private async processImportBatch(batchId: string) {
    const batch = await this.prisma.productImportBatch.findUnique({
      where: { id: batchId },
    });
    if (!batch) return;
    if (!['queued', 'processing'].includes(batch.status)) return;

    const raw = fromJson<Record<string, unknown>>(batch.rawJson, {});
    const items = Array.isArray(raw.items)
      ? (raw.items as ProductImportItemDto[])
      : [];
    if (items.length === 0) {
      await this.prisma.productImportBatch.update({
        where: { id: batchId },
        data: {
          status: 'failed',
          rawJson: toJsonString({
            ...raw,
            failedAt: new Date().toISOString(),
            failureReason: 'PRODUCT_IMPORT_BATCH_ITEMS_NOT_AVAILABLE',
          }),
        },
      });
      return;
    }

    const startedAt =
      typeof raw.startedAt === 'string' ? raw.startedAt : new Date().toISOString();
    await this.prisma.productImportBatch.update({
      where: { id: batchId },
      data: {
        status: 'processing',
        totalCount: items.length,
        succeededCount: 0,
        failedCount: 0,
        rawJson: toJsonString({
          ...raw,
          startedAt,
          progress: {
            succeededCount: 0,
            failedCount: 0,
            createdCount: 0,
            updatedCount: 0,
          },
        }),
      },
    });

    let succeededCount = 0;
    let failedCount = 0;
    let createdCount = 0;
    let updatedCount = 0;
    const importedProductIds: string[] = [];

    for (const item of items) {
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

      await this.prisma.productImportBatch.update({
        where: { id: batchId },
        data: {
          succeededCount,
          failedCount,
          rawJson: toJsonString({
            ...raw,
            startedAt,
            progress: {
              succeededCount,
              failedCount,
              createdCount,
              updatedCount,
              processedCount: succeededCount + failedCount,
              importedProductIds: importedProductIds.slice(-50),
            },
          }),
        },
      });
    }

    const completedAt = new Date().toISOString();
    await this.prisma.productImportBatch.update({
      where: { id: batchId },
      data: {
        status: failedCount > 0 ? 'completed_with_errors' : 'completed',
        succeededCount,
        failedCount,
        rawJson: toJsonString({
          ...raw,
          startedAt,
          completedAt,
          progress: {
            succeededCount,
            failedCount,
            createdCount,
            updatedCount,
            processedCount: succeededCount + failedCount,
            importedProductIds,
          },
        }),
      },
    });
  }

  private async buildBatchSummary(batch: {
    id: string;
    batchSource: string;
    status: string;
    totalCount: number;
    succeededCount: number;
    failedCount: number;
    createdAt: Date;
  }) {
    const [
      productCount,
      searchableProductCount,
      productsWithEmbeddingCount,
      embeddingCount,
    ] = await Promise.all([
      this.prisma.product.count({ where: { importBatchId: batch.id } }),
      this.prisma.product.count({
        where: { importBatchId: batch.id, tagStatus: 'verified' },
      }),
      this.prisma.product.count({
        where: { importBatchId: batch.id, embeddings: { some: {} } },
      }),
      this.prisma.productImageEmbedding.count({
        where: { product: { importBatchId: batch.id } },
      }),
    ]);

    return {
      batchId: batch.id,
      batchSource: batch.batchSource,
      status: batch.status,
      totalCount: batch.totalCount,
      succeededCount: batch.succeededCount,
      failedCount: batch.failedCount,
      productCount,
      searchableProductCount,
      productsWithEmbeddingCount,
      embeddingCount,
      embeddingCoverage:
        productCount > 0
          ? Number((productsWithEmbeddingCount / productCount).toFixed(4))
          : 0,
      createdAt: batch.createdAt.toISOString(),
    };
  }

  private buildProductWhere(input: ListProductsInput): Prisma.ProductWhereInput {
    const platform = this.cleanOptionalString(input.platform);
    const tagStatus = this.cleanOptionalString(input.tagStatus);
    const batchId = this.cleanOptionalString(input.batchId);
    const brand = this.cleanOptionalString(input.brand);
    const keyword = this.cleanOptionalString(input.keyword);

    return {
      ...(platform ? { platform } : {}),
      ...(tagStatus ? { tagStatus } : {}),
      ...(batchId ? { importBatchId: batchId } : {}),
      ...(brand ? { brand } : {}),
      ...(input.hasEmbedding === true ? { embeddings: { some: {} } } : {}),
      ...(input.hasEmbedding === false ? { embeddings: { none: {} } } : {}),
      ...(keyword
        ? {
            OR: [
              { title: { contains: keyword } },
              { externalId: { contains: keyword } },
              { shopName: { contains: keyword } },
              { productUrl: { contains: keyword } },
            ],
          }
        : {}),
    };
  }

  private summarizeBatchRaw(rawJson: string) {
    const raw = fromJson<Record<string, unknown>>(rawJson, {});
    const items = Array.isArray(raw.items) ? raw.items : [];
    const summarized = { ...raw };
    delete summarized.items;
    return {
      ...summarized,
      itemCount: items.length,
    };
  }

  private formatProductListItem(
    product: Product & {
      _count?: { embeddings?: number; tagAudits?: number };
    },
  ) {
    const embeddingCount = product._count?.embeddings ?? 0;
    return {
      productId: product.id,
      importBatchId: product.importBatchId,
      externalId: product.externalId,
      platform: product.platform,
      title: product.title,
      price: { amount: product.priceAmount, currency: product.currency },
      stockStatus: product.stockStatus,
      shopName: product.shopName,
      shopType: product.shopType,
      productUrl: product.productUrl,
      imageUrl: product.imagePublicUrl ?? product.sourceImageUrl,
      imageRef:
        product.imageBucketGroup && product.imageObjectKey
          ? {
              bucketGroup: product.imageBucketGroup,
              objectKey: product.imageObjectKey,
            }
          : null,
      tagStatus: product.tagStatus,
      tagConfidence: product.tagConfidence,
      brand: product.brand,
      category: product.category,
      modelLine: product.modelLine,
      colorFamily: product.colorFamily,
      colorway: product.colorway,
      shoeType: product.shoeType,
      embeddingReady: embeddingCount > 0,
      counts: {
        embeddings: embeddingCount,
        tagAudits: product._count?.tagAudits ?? 0,
      },
      createdAt: product.createdAt.toISOString(),
      updatedAt: product.updatedAt.toISOString(),
    };
  }

  private buildProductUpdateData(body: Record<string, unknown>) {
    const data: Record<string, unknown> = {};
    const stringFields = [
      'title',
      'priceAmount',
      'currency',
      'shopName',
      'shopType',
      'productUrl',
      'sourceImageUrl',
      'imagePublicUrl',
      'tagStatus',
      'brand',
      'category',
      'modelLine',
      'colorFamily',
      'colorway',
      'shoeType',
    ];

    if ('price' in body && !('priceAmount' in body)) {
      const price = this.readString(body.price);
      if (!price) throw new BadRequestException('PRODUCT_UPDATE_PRICE_INVALID');
      data.priceAmount = price;
    }

    if ('stockStatus' in body) {
      const stockStatus = this.readString(body.stockStatus);
      if (!stockStatus || !PRODUCT_STOCK_STATUSES.includes(stockStatus as ProductImportItemDto['stockStatus'])) {
        throw new BadRequestException('PRODUCT_UPDATE_STOCK_STATUS_INVALID');
      }
      data.stockStatus = stockStatus;
    }

    for (const field of stringFields) {
      if (!(field in body)) continue;
      const value = body[field];
      if (value === null) {
        if (['title', 'priceAmount', 'currency', 'productUrl', 'tagStatus'].includes(field)) {
          throw new BadRequestException(`PRODUCT_UPDATE_${field.toUpperCase()}_INVALID`);
        }
        data[field] = null;
        continue;
      }
      const stringValue = this.readString(value);
      if (!stringValue) {
        throw new BadRequestException(`PRODUCT_UPDATE_${field.toUpperCase()}_INVALID`);
      }
      data[field] = stringValue;
    }

    if ('keywords' in body) {
      if (!Array.isArray(body.keywords)) {
        throw new BadRequestException('PRODUCT_UPDATE_KEYWORDS_INVALID');
      }
      data.keywordsJson = toJsonArrayString(
        body.keywords.filter((item): item is string => typeof item === 'string' && item.length > 0),
      );
    }

    if ('normalizedTags' in body) {
      if (!this.isRecord(body.normalizedTags)) {
        throw new BadRequestException('PRODUCT_UPDATE_NORMALIZED_TAGS_INVALID');
      }
      data.normalizedTagsJson = toJsonString(body.normalizedTags);
    }

    if ('rawPayload' in body) {
      if (!this.isRecord(body.rawPayload)) {
        throw new BadRequestException('PRODUCT_UPDATE_RAW_PAYLOAD_INVALID');
      }
      data.rawPayloadJson = toJsonString(body.rawPayload);
    }

    if ('tagConfidence' in body) {
      const value = this.toOptionalNumber(body.tagConfidence);
      if (value === null || value < 0 || value > 1) {
        throw new BadRequestException('PRODUCT_UPDATE_TAG_CONFIDENCE_INVALID');
      }
      data.tagConfidence = value;
    }

    return data as Prisma.ProductUpdateInput;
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
      ? (await this.storage.getSignedReadUrl?.({
          bucketGroup: storedImage.bucketGroup,
          objectKey: storedImage.objectKey,
          expiresSeconds: 900,
        })) ?? null
      : null;

    const tagInput = {
      title: item.title,
      platform: item.platform,
      brandHint: item.brandHint,
      imageUrl: signedImageUrl ?? item.imageUrl ?? null,
      rawPayload: item.rawPayload,
    };
    const sourceTag = this.buildTagFromSourceAttributes(item);
    const modelA = sourceTag ?? (await this.model.tagProduct(tagInput));
    const consensus = sourceTag
      ? this.buildSourceAttributeConsensus(sourceTag)
      : this.buildConsensus(modelA);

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
      await this.prisma.productImageEmbedding.deleteMany({
        where: { productId: existingProduct.id },
      });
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
        modelAJson: toJsonString(
          sourceTag
            ? { source: 'rawPayload.attributes', result: sourceTag }
            : modelA,
        ),
        modelBJson: toJsonString({
          skipped: true,
          reason: sourceTag
            ? 'source_attributes_already_normalized'
            : 'final_link_uses_single_real_vision_model',
        }),
        consensusJson: toJsonString(consensus.tag),
        conflictJson: toJsonString(consensus.conflict),
      },
    });

    if (consensus.accepted) {
      await this.createPrimaryImageEmbedding({
        productId: product.id,
        item,
        tag: consensus.tag,
        storedImage,
        signedImageUrl,
      });
      await this.createStyleImageEmbeddings({
        productId: product.id,
        item,
        tag: consensus.tag,
      });
    }

    return {
      productId: product.id,
      action: existingProduct ? ('updated' as const) : ('created' as const),
    };
  }

  private async createPrimaryImageEmbedding(input: {
    productId: string;
    item: ProductImportItemDto;
    tag: ProductTagResult;
    storedImage: { bucketGroup: string; objectKey: string; publicUrl?: string | null } | null;
    signedImageUrl: string | null;
  }) {
    const textHint = this.buildEmbeddingText({
      title: input.item.title,
      platform: input.item.platform,
      tag: input.tag,
    });
    const tags = {
      platform: input.item.platform,
      brand: input.tag.brand,
      modelLine: input.tag.modelLine,
      colorFamily: input.tag.colorFamily,
      colorway: input.tag.colorway,
    };
    const imageUrl =
      input.signedImageUrl && !input.signedImageUrl.startsWith('mock://')
        ? input.signedImageUrl
        : input.item.imageUrl ?? null;

    try {
      const embedding = imageUrl
        ? await this.embedImageForVector({
            imageUrl,
            textHint,
            tags,
            role: 'product_main',
            productId: input.productId,
          })
        : await this.embeddingProvider.embedText({
            text: textHint,
            tags,
          });

      await this.prisma.productImageEmbedding.create({
        data: {
          id: createId('product_emb'),
          productId: input.productId,
          styleId: null,
          imageRole: 'main',
          sourceImageUrl: input.item.imageUrl ?? null,
          imageBucketGroup: input.storedImage?.bucketGroup ?? null,
          imageObjectKey: input.storedImage?.objectKey ?? null,
          provider: embedding.provider,
          modelName: embedding.modelName,
          dimension: embedding.dimension,
          vectorJson: JSON.stringify(embedding.vector),
          vectorHash: embedding.vectorHash,
          qualityScore: imageUrl ? 1 : 0.4,
          preprocessJson: toJsonString(this.buildOptionalPreprocessMetadata(embedding)),
        },
      });
    } catch (error) {
      await this.prisma.productTagAudit.create({
        data: {
          id: createId('product_audit'),
          productId: input.productId,
          status: 'embedding_failed',
          conflictJson: toJsonString({
            message: error instanceof Error ? error.message : 'PRODUCT_EMBEDDING_FAILED',
          }),
        },
      });
    }
  }

  private async createStyleImageEmbeddings(input: {
    productId: string;
    item: ProductImportItemDto;
    tag: ProductTagResult;
  }) {
    const styleImages = this.extractStyleImages(input.item.rawPayload).slice(0, 12);
    if (styleImages.length === 0) return;

    const baseText = this.buildEmbeddingText({
      title: input.item.title,
      platform: input.item.platform,
      tag: input.tag,
    });

    for (const styleImage of styleImages) {
      try {
        const storedStyleImage = await this.storeStyleImage({
          productId: input.productId,
          styleId: styleImage.styleId,
          imageUrl: styleImage.imageUrl,
        });
        const signedStyleImageUrl = storedStyleImage
          ? (await this.storage.getSignedReadUrl?.({
              bucketGroup: storedStyleImage.bucketGroup,
              objectKey: storedStyleImage.objectKey,
              expiresSeconds: 900,
            })) ?? null
          : null;
        const imageUrl =
          signedStyleImageUrl && !signedStyleImageUrl.startsWith('mock://')
            ? signedStyleImageUrl
            : styleImage.imageUrl;
        const embedding = await this.embedImageForVector({
          imageUrl,
          textHint: [baseText, styleImage.styleName].filter(Boolean).join(' '),
          tags: {
            platform: input.item.platform,
            brand: input.tag.brand,
            modelLine: input.tag.modelLine,
            colorFamily: input.tag.colorFamily,
            colorway: input.tag.colorway,
            styleId: styleImage.styleId,
            styleName: styleImage.styleName,
          },
          role: 'product_style',
          productId: input.productId,
          styleId: styleImage.styleId,
        });

        await this.prisma.productImageEmbedding.create({
          data: {
            id: createId('product_emb'),
            productId: input.productId,
            styleId: styleImage.styleId,
            imageRole: 'style',
            sourceImageUrl: styleImage.imageUrl,
            imageBucketGroup: storedStyleImage?.bucketGroup ?? null,
            imageObjectKey: storedStyleImage?.objectKey ?? null,
            provider: embedding.provider,
            modelName: embedding.modelName,
            dimension: embedding.dimension,
            vectorJson: JSON.stringify(embedding.vector),
            vectorHash: embedding.vectorHash,
            qualityScore: 0.85,
            preprocessJson: toJsonString(this.buildPreprocessMetadata(embedding.preprocess)),
          },
        });
      } catch (error) {
        await this.prisma.productTagAudit.create({
          data: {
            id: createId('product_audit'),
            productId: input.productId,
            status: 'style_embedding_failed',
            conflictJson: toJsonString({
              styleId: styleImage.styleId,
              message: error instanceof Error ? error.message : 'STYLE_EMBEDDING_FAILED',
            }),
          },
        });
      }
    }
  }

  private async createEmbeddingsForExistingProduct(product: Product) {
    const rawPayload = fromJson<Record<string, unknown>>(product.rawPayloadJson, {});
    const tag = this.productTagFromProduct(product);
    const baseText = this.buildEmbeddingText({
      title: product.title,
      platform: product.platform,
      tag,
    });
    const tags = {
      platform: product.platform,
      brand: product.brand,
      modelLine: product.modelLine,
      colorFamily: product.colorFamily,
      colorway: product.colorway,
    };
    const mainImageUrl = await this.resolveProductImageUrl(product);
    if (!mainImageUrl) {
      throw new InternalServerErrorException('PRODUCT_IMAGE_NOT_AVAILABLE_FOR_EMBEDDING');
    }

    const created: EmbeddingResult[] = [];
    const mainEmbedding = await this.embedImageForVector({
      imageUrl: mainImageUrl,
      textHint: baseText,
      tags,
      role: 'product_main',
      productId: product.id,
    });
    await this.prisma.productImageEmbedding.create({
      data: {
        id: createId('product_emb'),
        productId: product.id,
        styleId: null,
        imageRole: 'main',
        sourceImageUrl: product.sourceImageUrl,
        imageBucketGroup: product.imageBucketGroup,
        imageObjectKey: product.imageObjectKey,
        provider: mainEmbedding.provider,
        modelName: mainEmbedding.modelName,
        dimension: mainEmbedding.dimension,
        vectorJson: JSON.stringify(mainEmbedding.vector),
        vectorHash: mainEmbedding.vectorHash,
        qualityScore: 1,
        preprocessJson: toJsonString(this.buildPreprocessMetadata(mainEmbedding.preprocess)),
      },
    });
    created.push(mainEmbedding);

    for (const styleImage of this.extractStyleImages(rawPayload).slice(0, 12)) {
      const storedStyleImage = await this.storeStyleImage({
        productId: product.id,
        styleId: styleImage.styleId,
        imageUrl: styleImage.imageUrl,
      });
      const signedStyleImageUrl = storedStyleImage
        ? (await this.storage.getSignedReadUrl?.({
            bucketGroup: storedStyleImage.bucketGroup,
            objectKey: storedStyleImage.objectKey,
            expiresSeconds: 900,
          })) ?? null
        : null;
      const imageUrl = signedStyleImageUrl && !signedStyleImageUrl.startsWith('mock://')
        ? signedStyleImageUrl
        : styleImage.imageUrl;
      const embedding = await this.embedImageForVector({
        imageUrl,
        textHint: [baseText, styleImage.styleName].filter(Boolean).join(' '),
        tags: {
          ...tags,
          styleId: styleImage.styleId,
          styleName: styleImage.styleName,
        },
        role: 'product_style',
        productId: product.id,
        styleId: styleImage.styleId,
      });
      await this.prisma.productImageEmbedding.create({
        data: {
          id: createId('product_emb'),
          productId: product.id,
          styleId: styleImage.styleId,
          imageRole: 'style',
          sourceImageUrl: styleImage.imageUrl,
          imageBucketGroup: storedStyleImage?.bucketGroup ?? null,
          imageObjectKey: storedStyleImage?.objectKey ?? null,
          provider: embedding.provider,
          modelName: embedding.modelName,
          dimension: embedding.dimension,
          vectorJson: JSON.stringify(embedding.vector),
          vectorHash: embedding.vectorHash,
          qualityScore: 0.85,
          preprocessJson: toJsonString(this.buildPreprocessMetadata(embedding.preprocess)),
        },
      });
      created.push(embedding);
    }

    return created;
  }

  private async embedImageForVector(input: {
    imageUrl: string;
    textHint: string;
    tags: Record<string, unknown>;
    role: ImageEmbeddingRole;
    productId?: string | null;
    styleId?: string | null;
  }): Promise<EmbeddingWithPreprocess> {
    const preprocessed = await this.imagePreprocessor.preprocess({
      imageUrl: input.imageUrl,
      role: input.role,
      productId: input.productId ?? null,
      styleId: input.styleId ?? null,
      tags: input.tags,
    });

    const embedding = await this.embeddingProvider.embedImage({
      imageUrl: preprocessed.embeddingImageUrl,
      textHint: input.textHint,
      tags: {
        ...input.tags,
        embeddingPreprocess: {
          strategy: preprocessed.strategy,
          usedOriginalImage: preprocessed.usedOriginalImage,
          metadata: preprocessed.metadata,
        },
      },
    });

    return {
      ...embedding,
      preprocess: preprocessed,
    };
  }

  private buildPreprocessMetadata(preprocess: ImageEmbeddingPreprocessResult) {
    return {
      strategy: preprocess.strategy,
      usedOriginalImage: preprocess.usedOriginalImage,
      metadata: preprocess.metadata,
    };
  }

  private buildOptionalPreprocessMetadata(embedding: EmbeddingResult | EmbeddingWithPreprocess) {
    if ('preprocess' in embedding) return this.buildPreprocessMetadata(embedding.preprocess);
    return {
      strategy: 'text_embedding_no_image',
      usedOriginalImage: true,
      metadata: {},
    };
  }

  private productTagFromProduct(product: Product): ProductTagResult {
    return {
      category: product.category ?? 'shoe',
      brand: product.brand,
      modelLine: product.modelLine,
      colorFamily: product.colorFamily,
      colorway: product.colorway,
      shoeType: product.shoeType,
      keywords: fromJson<string[]>(product.keywordsJson, []),
      confidence: product.tagConfidence ?? 0,
      raw: fromJson<Record<string, unknown>>(product.normalizedTagsJson, {}),
    };
  }

  private async resolveProductImageUrl(product: Product) {
    if (product.imageBucketGroup && product.imageObjectKey) {
      const signedUrl = await this.storage.getSignedReadUrl?.({
        bucketGroup: product.imageBucketGroup,
        objectKey: product.imageObjectKey,
        expiresSeconds: 900,
      });
      if (signedUrl && !signedUrl.startsWith('mock://')) return signedUrl;
    }
    return product.imagePublicUrl ?? product.sourceImageUrl ?? null;
  }

  private async resolveDiagnosticImageUrl(input: {
    assetId?: string;
    imageUrl?: string;
  }) {
    const imageUrl = this.cleanOptionalString(input.imageUrl);
    if (imageUrl) return imageUrl;

    const assetId = this.cleanOptionalString(input.assetId);
    if (!assetId) throw new BadRequestException('ANN_DIAGNOSTIC_IMAGE_REQUIRED');

    const asset = await this.prisma.imageAsset.findUnique({
      where: { id: assetId },
    });
    if (!asset) throw new BadRequestException('ANN_DIAGNOSTIC_ASSET_NOT_FOUND');
    if (asset.uploadStatus !== 'uploaded') {
      throw new BadRequestException('ANN_DIAGNOSTIC_ASSET_NOT_UPLOADED');
    }

    const signedUrl = await this.storage.getSignedReadUrl?.({
      bucketGroup: asset.bucketGroup,
      objectKey: asset.objectKey,
      expiresSeconds: 900,
    });
    if (!signedUrl || signedUrl.startsWith('mock://')) {
      throw new InternalServerErrorException('ANN_DIAGNOSTIC_ASSET_SIGN_URL_FAILED');
    }
    return signedUrl;
  }

  private async getEmbeddingGroups() {
    const embeddings = await this.prisma.productImageEmbedding.findMany({
      select: {
        provider: true,
        modelName: true,
        dimension: true,
      },
    });
    const groups = new Map<
      string,
      { provider: string; modelName: string | null; dimension: number; count: number }
    >();
    for (const embedding of embeddings) {
      const key = `${embedding.provider}:${embedding.modelName ?? ''}:${embedding.dimension}`;
      const group = groups.get(key) ?? {
        provider: embedding.provider,
        modelName: embedding.modelName,
        dimension: embedding.dimension,
        count: 0,
      };
      group.count += 1;
      groups.set(key, group);
    }
    return [...groups.values()].sort((a, b) => b.count - a.count);
  }

  private clampPositiveInteger(
    value: unknown,
    fallback: number,
    max: number,
  ) {
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) return fallback;
    return Math.min(parsed, max);
  }

  private clampNonNegativeInteger(value: unknown, fallback: number) {
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) return fallback;
    return parsed;
  }

  private assertRealEmbeddingProvider() {
    const provider = this.config.get<string>('embedding.provider');
    const allowMockProviders = this.config.get<boolean>('runtime.allowMockProviders') === true;
    if (provider === 'hash' && !allowMockProviders) {
      throw new InternalServerErrorException('HASH_EMBEDDING_PROVIDER_DISABLED_OUTSIDE_DEV');
    }
    if (!provider || provider === 'hash') {
      throw new InternalServerErrorException('REAL_EMBEDDING_PROVIDER_REQUIRED');
    }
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

  private cleanOptionalString(value: unknown) {
    return typeof value === 'string' && value.trim().length > 0
      ? value.trim()
      : null;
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

    return this.loadImageFromUrl(item.imageUrl, `${item.externalId ?? 'product'}.jpg`, item.imageContentType);
  }

  private async storeStyleImage(input: {
    productId: string;
    styleId: string | null;
    imageUrl: string;
  }) {
    const imageContent = await this.loadImageFromUrl(
      input.imageUrl,
      `${input.productId}-${input.styleId ?? 'style'}.jpg`,
    );
    if (!imageContent) return null;

    try {
      return await this.storage.putImage({
        assetId: createId('product_style_asset'),
        assetGroupId: input.productId,
        variantType: 'demo_asset',
        content: imageContent.buffer,
        contentType: imageContent.contentType,
        originalFilename: imageContent.filename,
        objectKeyPrefix: 'products/styles',
      });
    } catch {
      return null;
    }
  }

  private async loadImageFromUrl(imageUrl: string, filename: string, contentType?: string) {
    try {
      const response = await fetch(imageUrl);
      if (!response.ok) return null;
      const arrayBuffer = await response.arrayBuffer();
      return {
        buffer: Buffer.from(arrayBuffer),
        contentType: response.headers.get('content-type') ?? contentType ?? 'image/jpeg',
        filename,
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

  private buildConsensus(modelA: ProductTagResult): ConsensusResult {
    const conflict: Record<string, unknown> = {};
    const accepted = modelA.confidence >= 0.25;
    const tag = {
      category: modelA.category,
      brand: modelA.brand,
      modelLine: modelA.modelLine,
      colorFamily: modelA.colorFamily,
      colorway: modelA.colorway,
      shoeType: modelA.shoeType,
      keywords: [...new Set(modelA.keywords)],
      confidence: Number(modelA.confidence.toFixed(3)),
      raw: {
        consensusSource: 'vision_model',
      },
    };

    return {
      accepted,
      status: accepted ? 'accepted' : 'low_confidence',
      tag,
      conflict,
    };
  }

  private buildSourceAttributeConsensus(tag: ProductTagResult): ConsensusResult {
    return {
      accepted: true,
      status: 'accepted_source_attributes',
      tag,
      conflict: {},
    };
  }

  private buildTagFromSourceAttributes(item: ProductImportItemDto): ProductTagResult | null {
    const attributes = this.getRawPayloadRecord(item.rawPayload, 'attributes');
    if (!attributes) return null;

    const brand = this.readString(attributes.brand) ?? item.brandHint ?? null;
    const category =
      this.readString(attributes.category) ??
      this.readString(attributes.normalizedCategory) ??
      'shoe';
    if (!brand || !category) return null;

    const modelLine = this.readString(attributes.modelLine);
    const colorOptions = Array.isArray(attributes.colorOptions)
      ? attributes.colorOptions.filter((value): value is string => typeof value === 'string')
      : [];
    const colorFamily =
      this.readString(attributes.colorFamily) ??
      this.readString(attributes.color) ??
      colorOptions[0] ??
      null;

    const keywords = [
      item.title,
      brand,
      modelLine,
      colorFamily,
      this.readString(attributes.shoeType),
      this.readString(attributes.scene),
    ].filter((value): value is string => Boolean(value));

    return {
      category,
      brand,
      modelLine,
      colorFamily,
      colorway: this.readString(attributes.colorway) ?? colorFamily,
      shoeType: this.readString(attributes.shoeType) ?? this.readString(attributes.normalizedCategory),
      keywords: [...new Set(keywords)],
      confidence: 0.95,
      raw: {
        provider: 'source_attributes',
        source: 'rawPayload.attributes',
      },
    };
  }

  private getRawPayloadRecord(
    rawPayload: Record<string, unknown> | undefined,
    key: string,
  ): Record<string, unknown> | null {
    const value = rawPayload?.[key];
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  }

  private readString(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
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

  private extractStyleImages(rawPayload?: Record<string, unknown>) {
    const media = rawPayload?.media;
    const skuOptions = rawPayload?.skuOptions;
    const mediaImages =
      media && typeof media === 'object' && Array.isArray((media as Record<string, unknown>).styleImages)
        ? ((media as Record<string, unknown>).styleImages as unknown[])
        : [];
    const skuImages =
      skuOptions && typeof skuOptions === 'object' && Array.isArray((skuOptions as Record<string, unknown>).styles)
        ? ((skuOptions as Record<string, unknown>).styles as unknown[])
        : [];

    const seen = new Set<string>();
    return [...mediaImages, ...skuImages]
      .map((item) => {
        if (!item || typeof item !== 'object') return null;
        const record = item as Record<string, unknown>;
        const imageUrl = typeof record.imageUrl === 'string' ? record.imageUrl : null;
        if (!imageUrl || seen.has(imageUrl)) return null;
        seen.add(imageUrl);
        return {
          styleId: typeof record.styleId === 'string' ? record.styleId : null,
          styleName:
            typeof record.styleName === 'string'
              ? record.styleName
              : typeof record.name === 'string'
                ? record.name
                : null,
          imageUrl,
        };
      })
      .filter((item): item is { styleId: string | null; styleName: string | null; imageUrl: string } =>
        Boolean(item),
      );
  }
}
