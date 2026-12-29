import * as fs from 'fs';
import * as path from 'path';

export interface C1EmbeddingRecord {
  id: string;
  styleId: string | null;
  imageRole: string;
  vector: number[];
}

export interface C1ProductFixture {
  id: string;
  externalId: string;
  platform: string;
  title: string;
  priceAmount: string;
  stockStatus: string;
  shopName: string;
  shopType: string;
  brand: string | null;
  category: string;
  modelLine: string | null;
  colorFamily: string | null;
  colorway: string | null;
  shoeType: string | null;
  freeShipping?: boolean;
  embeddings: C1EmbeddingRecord[];
}

export interface C1ProfileFixture {
  category: string;
  brand: string | null;
  modelLine: string | null;
  colorFamily: string | null;
  colorway?: string | null;
  shoeType: string | null;
  keywords: string[];
}

export interface C1QueryFixture {
  queryId: string;
  scenario: string;
  description: string;
  categoryBucket?: 'visible_logo' | 'occluded_logo' | 'similar_rival';
  imageAssetRef?: string;
  queryVector: number[];
  initialEmptyFilters?: Record<string, unknown>;
  explicitFilters: Record<string, unknown>;
  relevantProductIds: string[];
  reviewerARelevantIds?: string[];
  reviewerBRelevantIds?: string[];
  adjudicated?: boolean;
  profiles: {
    correct: C1ProfileFixture;
    missing: C1ProfileFixture;
    wrong: C1ProfileFixture;
  };
}

export interface C1Dataset {
  datasetId: string;
  datasetKind: 'synthetic_controlled_fixture' | 'formal_labelled_photos';
  seed: string;
  embedding: {
    provider: string;
    model: string;
    version: string;
    dimension: number;
    kind: 'visual' | 'multimodal';
  };
  thresholds: {
    k: number;
    annMinScore: number;
    resultMinScore: number;
    scanBatchSize: number;
  };
  notes?: string;
  products: C1ProductFixture[];
  queries: C1QueryFixture[];
}

export interface C1DatasetValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  formalReady: boolean;
  formalBlockReasons: string[];
  bucketCounts: Record<string, number>;
}

export function loadC1Dataset(datasetPath: string): {
  dataset: C1Dataset;
  validation: C1DatasetValidationResult;
} {
  const resolved = path.resolve(datasetPath);
  const raw = fs.readFileSync(resolved, 'utf8');
  const dataset = JSON.parse(raw) as C1Dataset;
  const validation = validateC1Dataset(dataset);
  return { dataset, validation };
}

export function validateC1Dataset(dataset: C1Dataset): C1DatasetValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const formalBlockReasons: string[] = [];
  const bucketCounts: Record<string, number> = {
    visible_logo: 0,
    occluded_logo: 0,
    similar_rival: 0,
  };

  if (!dataset || typeof dataset !== 'object') {
    return {
      valid: false,
      errors: ['Dataset payload must be an object.'],
      warnings,
      formalReady: false,
      formalBlockReasons: ['Dataset payload invalid.'],
      bucketCounts,
    };
  }
  if (!dataset.datasetId || typeof dataset.datasetId !== 'string') {
    errors.push('Missing datasetId.');
  }
  const dim = dataset.embedding?.dimension;
  if (!Number.isInteger(dim) || dim <= 0) {
    errors.push('embedding.dimension must be a positive integer.');
  }

  const productIds = new Set<string>();
  for (const product of dataset.products ?? []) {
    if (!product.id || productIds.has(product.id)) {
      errors.push(`Duplicate or missing product.id: ${String(product.id)}`);
    }
    productIds.add(product.id);
    if (!Array.isArray(product.embeddings) || product.embeddings.length === 0) {
      errors.push(`Product ${product.id} must have at least one embedding.`);
    }
    for (const emb of product.embeddings ?? []) {
      if (!Array.isArray(emb.vector) || emb.vector.length !== dim) {
        errors.push(
          `Embedding ${emb.id} on product ${product.id} has dimension ${emb.vector?.length ?? 0}, expected ${dim}.`,
        );
      } else if (!emb.vector.every((v) => typeof v === 'number' && Number.isFinite(v))) {
        errors.push(`Embedding ${emb.id} contains non-finite numbers.`);
      }
    }
  }

  const queryIds = new Set<string>();
  for (const query of dataset.queries ?? []) {
    if (!query.queryId || queryIds.has(query.queryId)) {
      errors.push(`Duplicate or missing queryId: ${String(query.queryId)}`);
    }
    queryIds.add(query.queryId);
    if (!Array.isArray(query.queryVector) || query.queryVector.length !== dim) {
      errors.push(
        `Query ${query.queryId} vector dimension ${query.queryVector?.length ?? 0}, expected ${dim}.`,
      );
    }
    for (const relId of query.relevantProductIds ?? []) {
      if (!productIds.has(relId)) {
        errors.push(
          `Query ${query.queryId} references unknown relevantProductId: ${relId}`,
        );
      }
    }
    if (query.categoryBucket && query.categoryBucket in bucketCounts) {
      bucketCounts[query.categoryBucket] += 1;
    }
  }

  if (dataset.datasetKind !== 'formal_labelled_photos') {
    formalBlockReasons.push(
      'Current dataset is synthetic_controlled_fixture; formal 30-photo dual-annotated dataset is not present in package.',
    );
  } else {
    for (const bucket of ['visible_logo', 'occluded_logo', 'similar_rival'] as const) {
      if (bucketCounts[bucket] < 10) {
        formalBlockReasons.push(
          `Bucket ${bucket} has ${bucketCounts[bucket]}/10 required authorised photos.`,
        );
      }
    }
    const missingDualReview = (dataset.queries ?? []).filter(
      (q) =>
        !Array.isArray(q.reviewerARelevantIds) ||
        !Array.isArray(q.reviewerBRelevantIds) ||
        q.adjudicated !== true,
    );
    if (missingDualReview.length > 0) {
      formalBlockReasons.push(
        `${missingDualReview.length} queries lack completed two-reviewer independent annotations + adjudication.`,
      );
    }
    const missingImages = (dataset.queries ?? []).filter((q) => !q.imageAssetRef);
    if (missingImages.length > 0) {
      formalBlockReasons.push(
        `${missingImages.length} queries are missing authorised imageAssetRef.`,
      );
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    formalReady: errors.length === 0 && formalBlockReasons.length === 0,
    formalBlockReasons,
    bucketCounts,
  };
}

export function validateAnnotationCsv(csvPath: string): {
  rowCount: number;
  bucketCounts: Record<string, number>;
  completedDualAnnotationCount: number;
  readyForFormalImport: boolean;
  blockReasons: string[];
} {
  const raw = fs.readFileSync(path.resolve(csvPath), 'utf8');
  const lines = raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < 2) {
    return {
      rowCount: 0,
      bucketCounts: { visible_logo: 0, occluded_logo: 0, similar_rival: 0 },
      completedDualAnnotationCount: 0,
      readyForFormalImport: false,
      blockReasons: ['Annotation CSV has no data rows.'],
    };
  }
  const headers = lines[0].split(',').map((h) => h.trim());
  const idx = (name: string) => headers.indexOf(name);
  const bucketCounts: Record<string, number> = {
    visible_logo: 0,
    occluded_logo: 0,
    similar_rival: 0,
  };
  let completedDual = 0;
  let missingImage = 0;

  for (const line of lines.slice(1)) {
    const cols = line.split(',').map((c) => c.trim());
    const bucket = cols[idx('category_bucket')] ?? '';
    const imgRef = cols[idx('authorised_image_ref')] ?? '';
    const revA = cols[idx('reviewer_a_relevant_ids')] ?? '';
    const revB = cols[idx('reviewer_b_relevant_ids')] ?? '';
    const adj = cols[idx('adjudicated_relevant_ids')] ?? '';
    const status = cols[idx('adjudication_status')] ?? '';
    if (bucket in bucketCounts) bucketCounts[bucket] += 1;
    if (!imgRef) missingImage += 1;
    if (revA && revB && adj && status === 'reconciled') {
      completedDual += 1;
    }
  }

  const blockReasons: string[] = [];
  for (const bucket of ['visible_logo', 'occluded_logo', 'similar_rival']) {
    if (bucketCounts[bucket] < 10) {
      blockReasons.push(`Bucket ${bucket} has ${bucketCounts[bucket]}/10 rows.`);
    }
  }
  if (missingImage > 0) {
    blockReasons.push(`${missingImage} rows are missing authorised_image_ref.`);
  }
  if (completedDual < 30) {
    blockReasons.push(
      `Only ${completedDual}/30 rows have reconciled dual-reviewer labels.`,
    );
  }

  return {
    rowCount: lines.length - 1,
    bucketCounts,
    completedDualAnnotationCount: completedDual,
    readyForFormalImport: blockReasons.length === 0,
    blockReasons,
  };
}
