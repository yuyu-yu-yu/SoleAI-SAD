import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PrismaService } from '../../src/persistence/prisma/prisma.service';

export const API_SERVER_DIR = path.resolve(__dirname, '../..');

export interface RunRecord {
  runId: string;
  case: string;
  kind: string;
  policy?: string;
  schedule?: string;
  rep?: number;
  expected: unknown;
  observed: unknown;
  status: 'pass' | 'fail' | 'blocked' | 'not_run';
  durationMs: number;
  reason?: string;
  notes?: string;
}

export function createIsolatedSqliteDb(prefix: string): {
  dir: string;
  dbPath: string;
  databaseUrl: string;
  cleanup: () => void;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `soleai-a3-${prefix}-`));
  const dbPath = path.join(dir, 'exp.db');
  execFileSync('sqlite3', [dbPath], {
    input: fs.readFileSync(
      path.join(API_SERVER_DIR, 'prisma/migrations/000001_init/migration.sql'),
      'utf8',
    ),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  execFileSync('node', [path.join(API_SERVER_DIR, 'prisma/patch-sqlite-schema.mjs')], {
    cwd: API_SERVER_DIR,
    env: { ...process.env, DATABASE_URL: `file:${dbPath}` },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return {
    dir,
    dbPath,
    databaseUrl: `file:${dbPath}`,
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort temp cleanup
      }
    },
  };
}

export async function seedSyntheticShoeProducts(
  prisma: PrismaService,
  items: Array<{
    id: string;
    platform: string;
    price: string;
    title?: string;
    brand?: string;
    colorFamily?: string;
    category?: string;
    stockStatus?: string;
    batchId?: string | null;
    rowVersion?: number;
  }>,
) {
  for (const item of items) {
    const brand = item.brand ?? 'Nike';
    const colorFamily = item.colorFamily ?? 'white';
    const category = item.category ?? 'shoe';
    await prisma.product.create({
      data: {
        id: item.id,
        importBatchId: item.batchId ?? null,
        externalId: item.id,
        platform: item.platform,
        title: item.title ?? `${brand} Air Force 1 ${colorFamily} ${item.id}`,
        priceAmount: item.price,
        currency: 'CNY',
        stockStatus: item.stockStatus ?? 'in_stock',
        shopName: `${item.platform}_official`,
        shopType: 'official',
        productUrl: `https://example.invalid/p/${item.id}`,
        imagePublicUrl: `https://example.invalid/img/${item.id}.jpg`,
        tagStatus: 'verified',
        brand,
        category,
        modelLine: 'Air Force 1',
        colorFamily,
        colorway: colorFamily,
        shoeType: 'lifestyle',
        keywordsJson: JSON.stringify([
          brand.toLowerCase(),
          'air force 1',
          colorFamily,
          category,
          '板鞋',
        ]),
        normalizedTagsJson: JSON.stringify({
          brand,
          category,
          colorFamily,
          shoeType: 'lifestyle',
        }),
        rawPayloadJson: JSON.stringify({ syntheticFixtureId: item.id }),
        tagConfidence: 0.96,
        rowVersion: item.rowVersion ?? 1,
      },
    });
    await prisma.productImageEmbedding.create({
      data: {
        id: `emb_${item.id}`,
        productId: item.id,
        imageRole: 'main',
        embeddingKind: 'multimodal',
        provider: 'volcengine_doubao_vision',
        modelName: 'test-v1',
        dimension: 4,
        vectorJson: JSON.stringify([0.9, 0.1, 0.1, 0.1]),
        vectorHash: `vh_${item.id}`,
        qualityScore: 0.95,
      },
    });
  }
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Number(sorted[idx].toFixed(3));
}

export function summarizeLatencies(values: number[]) {
  if (values.length === 0) {
    return { count: 0, minMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, meanMs: 0 };
  }
  const sum = values.reduce((acc, v) => acc + v, 0);
  return {
    count: values.length,
    minMs: Number(Math.min(...values).toFixed(3)),
    p50Ms: percentile(values, 50),
    p95Ms: percentile(values, 95),
    maxMs: Number(Math.max(...values).toFixed(3)),
    meanMs: Number((sum / values.length).toFixed(3)),
  };
}
