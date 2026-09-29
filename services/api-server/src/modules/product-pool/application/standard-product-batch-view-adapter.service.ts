import { Injectable } from '@nestjs/common';
import { ProductImportBatch } from '@prisma/client';
import { fromJson } from '../../../common/utils/json';
import {
  ProductBatchAuditStatusRow,
  ProductBatchCounts,
  ProductBatchViewAdapter,
} from './product-batch-view-adapter.interface';

@Injectable()
export class StandardProductBatchViewAdapterService
  implements ProductBatchViewAdapter
{
  toRecentBatch(batch: ProductImportBatch): Record<string, unknown> {
    return {
      batchId: batch.id,
      batchSource: batch.batchSource,
      status: batch.status,
      totalCount: batch.totalCount,
      succeededCount: batch.succeededCount,
      failedCount: batch.failedCount,
      createdAt: batch.createdAt.toISOString(),
    };
  }

  toBatchSummary(
    batch: Pick<
      ProductImportBatch,
      | 'id'
      | 'batchSource'
      | 'status'
      | 'totalCount'
      | 'succeededCount'
      | 'failedCount'
      | 'createdAt'
    >,
    counts: ProductBatchCounts,
  ): Record<string, unknown> {
    return {
      batchId: batch.id,
      batchSource: batch.batchSource,
      status: batch.status,
      totalCount: batch.totalCount,
      succeededCount: batch.succeededCount,
      failedCount: batch.failedCount,
      productCount: counts.productCount,
      searchableProductCount: counts.searchableProductCount,
      productsWithEmbeddingCount: counts.productsWithEmbeddingCount,
      embeddingCount: counts.embeddingCount,
      embeddingCoverage:
        counts.productCount > 0
          ? Number(
              (counts.productsWithEmbeddingCount / counts.productCount).toFixed(
                4,
              ),
            )
          : 0,
      createdAt: batch.createdAt.toISOString(),
    };
  }

  summarizeRaw(rawJson: string): Record<string, unknown> {
    const raw = fromJson<Record<string, unknown>>(rawJson, {});
    const items = Array.isArray(raw.items) ? raw.items : [];
    const summarized = { ...raw };
    delete summarized.items;
    return {
      ...summarized,
      itemCount: items.length,
    };
  }

  toAuditStatusCounts(rows: ProductBatchAuditStatusRow[]) {
    return rows.map((row) => ({
      status: row.status,
      count: row.count,
    }));
  }
}
