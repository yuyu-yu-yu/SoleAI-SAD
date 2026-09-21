export default () => ({
  port: Number(process.env.API_SERVER_PORT ?? process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL,
  searchProvider: process.env.SEARCH_PROVIDER ?? 'mock',
  s3: {
    region: process.env.S3_REGION,
    compressedRecognitionBucket: process.env.S3_BUCKET_COMPRESSED_RECOGNITION,
    originalSourceBucket: process.env.S3_BUCKET_ORIGINAL_SOURCE,
    demoAssetsBucket: process.env.S3_BUCKET_DEMO_ASSETS,
  },
});
