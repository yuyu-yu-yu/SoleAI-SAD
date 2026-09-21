export default () => ({
  port: Number(process.env.API_SERVER_PORT ?? process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL,
  searchProvider: process.env.SEARCH_PROVIDER ?? 'mock',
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
