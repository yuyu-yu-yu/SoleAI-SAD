import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { StorageAdapter } from './storage-adapter.interface';
import { BUCKET_GROUPS } from './storage.constants';

@Injectable()
export class TencentCosStorageAdapterService implements StorageAdapter {
  constructor(private readonly config: ConfigService) {}

  async putImage(input: {
    assetId: string;
    assetGroupId: string;
    variantType: string;
    content?: Buffer;
    contentType?: string;
  }) {
    const bucketGroup = this.resolveBucketGroup(input.variantType);
    const bucketName = this.resolveBucketName(bucketGroup);
    const region = this.config.get<string>('objectStorage.region') ?? null;
    const objectKey = this.buildObjectKey(input);

    // Actual binary relay/upload should stay inside this adapter when multipart handling is added.
    return {
      provider: 'tencent_cos',
      bucketGroup,
      bucketName,
      region,
      objectKey,
      publicUrl: this.buildPublicUrl(bucketName, region, objectKey),
    };
  }

  private resolveBucketGroup(variantType: string) {
    if (variantType === 'original_source') return BUCKET_GROUPS.originalSource;
    if (variantType === 'demo_asset') return BUCKET_GROUPS.demoAssets;
    return BUCKET_GROUPS.compressedRecognition;
  }

  private resolveBucketName(bucketGroup: string): string | null {
    if (bucketGroup === BUCKET_GROUPS.originalSource) {
      return this.config.get<string>('objectStorage.buckets.originalSource') ?? null;
    }
    if (bucketGroup === BUCKET_GROUPS.demoAssets) {
      return this.config.get<string>('objectStorage.buckets.demoAssets') ?? null;
    }
    return this.config.get<string>('objectStorage.buckets.compressedRecognition') ?? null;
  }

  private buildObjectKey(input: { assetId: string; assetGroupId: string }) {
    const now = new Date();
    const yyyy = now.getUTCFullYear();
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(now.getUTCDate()).padStart(2, '0');
    return `${yyyy}/${mm}/${dd}/pending-session/${input.assetGroupId}/${input.assetId}.jpg`;
  }

  private buildPublicUrl(bucketName: string | null, region: string | null, objectKey: string) {
    if (!bucketName || !region) return null;
    return `https://${bucketName}.cos.${region}.myqcloud.com/${objectKey}`;
  }
}
