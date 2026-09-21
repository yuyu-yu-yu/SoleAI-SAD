export interface StoredImageRef {
  bucketGroup: string;
  objectKey: string;
}

export interface StorageAdapter {
  putImage(input: {
    assetId: string;
    assetGroupId: string;
    variantType: string;
  }): Promise<StoredImageRef>;
}
