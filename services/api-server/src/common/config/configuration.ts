export default () => ({
  port: Number(process.env.API_SERVER_PORT ?? process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL,
  searchProvider: process.env.SEARCH_PROVIDER ?? 'mock',
  marketplace: {
    searchMode: process.env.MARKETPLACE_SEARCH_MODE ?? 'fixture',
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
