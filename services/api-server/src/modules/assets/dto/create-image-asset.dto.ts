export class CreateImageAssetDto {
  assetGroupId?: string;
  variantType: 'compressed_recognition' | 'original_source';
  isPrimaryRecognitionAsset?: boolean;
  sourceType?: 'camera' | 'album' | 'demo';
  clientContext?: Record<string, unknown>;
}
