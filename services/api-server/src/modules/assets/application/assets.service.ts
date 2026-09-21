import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { createId } from '../../../common/utils/id';
import { CreateImageAssetDto } from '../dto/create-image-asset.dto';
import { MockStorageAdapterService } from '../../../adapters/storage/mock-storage-adapter.service';

@Injectable()
export class AssetsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: MockStorageAdapterService,
  ) {}

  async createImageAsset(dto: CreateImageAssetDto) {
    const assetId = createId('asset');
    const assetGroupId = dto.assetGroupId ?? createId('asset_group');
    const variantType = dto.variantType ?? 'compressed_recognition';
    const storedRef = await this.storage.putImage({ assetId, assetGroupId, variantType });

    const asset = await this.prisma.imageAsset.create({
      data: {
        id: assetId,
        assetGroupId,
        variantType,
        isPrimaryRecognitionAsset: dto.isPrimaryRecognitionAsset ?? variantType === 'compressed_recognition',
        sourceType: dto.sourceType ?? 'camera',
        bucketGroup: storedRef.bucketGroup,
        objectKey: storedRef.objectKey,
        uploadStatus: 'uploaded',
      },
    });

    return {
      assetId: asset.id,
      assetGroupId: asset.assetGroupId,
      variantType: asset.variantType,
      isPrimaryRecognitionAsset: asset.isPrimaryRecognitionAsset,
      uploadStatus: asset.uploadStatus,
      imageRef: {
        assetId: asset.id,
        bucketGroup: asset.bucketGroup,
        objectKey: asset.objectKey,
      },
    };
  }
}
