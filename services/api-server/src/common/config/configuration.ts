export default () => ({
  port: Number(process.env.API_SERVER_PORT ?? process.env.PORT ?? 3000),
  jsonBodyLimit: process.env.API_JSON_BODY_LIMIT ?? '10mb',
  databaseUrl: process.env.DATABASE_URL,
  runtime: {
    nodeEnv: process.env.NODE_ENV ?? 'development',
    allowMockProviders: false,
  },
  auth: {
    jwtSecret: process.env.JWT_SECRET ?? 'dev-secret-change-before-deploy',
    jwtExpiresSeconds: Number(process.env.JWT_EXPIRES_SECONDS ?? 60 * 60 * 24 * 30),
  },
  searchProvider: process.env.SEARCH_PROVIDER ?? 'local_product_pool',
  productDataProvider:
    process.env.PRODUCT_DATA_PROVIDER ??
    process.env.SEARCH_PROVIDER ??
    'local_product_pool',
  productImport: {
    imageTargetSize: Number(process.env.PRODUCT_IMPORT_IMAGE_TARGET_SIZE ?? 480),
    imageJpegQuality: Number(process.env.PRODUCT_IMPORT_IMAGE_JPEG_QUALITY ?? 88),
  },
  marketplace: {
    searchMode: process.env.MARKETPLACE_SEARCH_MODE ?? 'official',
    enabledPlatforms: process.env.MARKETPLACE_ENABLED_PLATFORMS ?? 'taobao,douyin,pdd,dewu,jd',
    taobao: {
      apiBaseUrl: process.env.MARKETPLACE_TAOBAO_API_BASE_URL,
      apiKey: process.env.MARKETPLACE_TAOBAO_API_KEY,
    },
    douyin: {
      apiBaseUrl: process.env.MARKETPLACE_DOUYIN_API_BASE_URL,
      apiKey: process.env.MARKETPLACE_DOUYIN_API_KEY,
    },
    pdd: {
      apiBaseUrl: process.env.MARKETPLACE_PDD_API_BASE_URL,
      apiKey: process.env.MARKETPLACE_PDD_API_KEY,
    },
    dewu: {
      apiBaseUrl: process.env.MARKETPLACE_DEWU_API_BASE_URL,
      apiKey: process.env.MARKETPLACE_DEWU_API_KEY,
    },
    jd: {
      apiBaseUrl: process.env.MARKETPLACE_JD_API_BASE_URL,
      apiKey: process.env.MARKETPLACE_JD_API_KEY,
    },
  },
  ann: {
    provider: process.env.ANN_PROVIDER ?? 'sqlite_vec',
    topK: Number(process.env.ANN_TOP_K ?? 50),
    minScore: Number(process.env.ANN_MIN_SCORE ?? 0.68),
  },
  search: {
    globalCandidateLimit: Number(process.env.SEARCH_GLOBAL_CANDIDATE_LIMIT ?? 30),
    visualVerifyMaxCandidates: Number(
      process.env.VISUAL_VERIFY_MAX_CANDIDATES ??
        process.env.LOCAL_PRODUCT_VISUAL_VERIFY_TOP_K ??
        3,
    ),
    visualVerifyConcurrency: Number(process.env.VISUAL_VERIFY_CONCURRENCY ?? 10),
    visualVerifyTimeoutMs: Number(process.env.VISUAL_VERIFY_TIMEOUT_MS ?? 30000),
    visualVerifyMinConfidence: Number(
      process.env.LOCAL_PRODUCT_VISUAL_VERIFY_MIN_CONFIDENCE ?? 0.5,
    ),
    timeoutMs: Number(process.env.SEARCH_TIMEOUT_MS ?? 12000),
    earlyResultMinCount: Number(process.env.SEARCH_EARLY_RESULT_MIN_COUNT ?? 3),
  },
  embedding: {
    provider: process.env.EMBEDDING_PROVIDER ?? 'volcengine_doubao_vision',
    imagePreprocessor: process.env.IMAGE_EMBEDDING_PREPROCESSOR ?? 'none',
    productEmbeddingKinds: parseCsv(
      process.env.PRODUCT_EMBEDDING_KINDS ?? 'visual',
    ),
    annEmbeddingKind: process.env.ANN_EMBEDDING_KIND ?? 'visual',
    queryEmbeddingKind: process.env.QUERY_EMBEDDING_KIND ?? 'visual',
    searchQueryEmbeddingKind:
      process.env.SEARCH_QUERY_EMBEDDING_KIND ?? 'multimodal',
    modelName: process.env.EMBEDDING_MODEL_NAME ?? 'doubao-embedding-vision',
    baseUrl: process.env.EMBEDDING_API_BASE_URL,
    apiKey: process.env.EMBEDDING_API_KEY,
    dimension: Number(process.env.EMBEDDING_DIMENSION ?? 1024),
    localWorkerBaseUrl: process.env.LOCAL_IMAGE_WORKER_BASE_URL ?? 'http://127.0.0.1:7800',
    localWorkerTimeoutMs: Number(process.env.LOCAL_IMAGE_WORKER_TIMEOUT_MS ?? 60000),
  },
  queryImagePreprocess: {
    paddingRatio: Number(process.env.QUERY_IMAGE_BBOX_PADDING_RATIO ?? 0.12),
    minConfidence: Number(process.env.QUERY_IMAGE_BBOX_MIN_CONFIDENCE ?? 0.2),
  },
  modelProviders: {
    vision: {
      provider:
        process.env.VISION_PROVIDER ??
        (process.env.MODEL_3 ? 'volcengine_ark' : process.env.MODEL_PROVIDER),
      baseUrl: process.env.VISION_MODEL_BASE_URL ?? process.env.BASE_URL_3,
      modelName: process.env.VISION_MODEL_NAME ?? process.env.MODEL_3,
      apiKey: process.env.VISION_MODEL_API_KEY ?? process.env.OPENAI_API_KEY_3,
    },
    chat: {
      provider:
        process.env.CHAT_PROVIDER ??
        (process.env.MODEL_2 ? 'deepseek' : process.env.MODEL_PROVIDER),
      baseUrl: process.env.CHAT_MODEL_BASE_URL ?? process.env.BASE_URL_2,
      modelName: process.env.CHAT_MODEL_NAME ?? process.env.MODEL_2,
      apiKey: process.env.CHAT_MODEL_API_KEY ?? process.env.OPENAI_API_KEY_2,
    },
  },
  objectStorage: {
    provider: process.env.OBJECT_STORAGE_PROVIDER ?? 'tencent_cos',
    region: process.env.OBJECT_STORAGE_REGION,
    endpoint: process.env.OBJECT_STORAGE_ENDPOINT,
    secretId: process.env.OBJECT_STORAGE_ACCESS_KEY_ID,
    secretKey: process.env.OBJECT_STORAGE_ACCESS_KEY_SECRET,
    buckets: {
      compressedRecognition: process.env.OBJECT_STORAGE_BUCKET_COMPRESSED_RECOGNITION,
      originalSource: process.env.OBJECT_STORAGE_BUCKET_ORIGINAL_SOURCE,
      demoAssets: process.env.OBJECT_STORAGE_BUCKET_DEMO_ASSETS,
    },
  },
});

function parseCsv(value: string) {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}
