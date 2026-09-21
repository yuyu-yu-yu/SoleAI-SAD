import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { createId } from '../../../common/utils/id';
import { CreateImageAssetDto } from '../dto/create-image-asset.dto';
import { StorageAdapter } from '../../../adapters/storage/storage-adapter.interface';
import { OBJECT_STORAGE_ADAPTER } from '../../../adapters/storage/storage.constants';

@Injectable()
export class AssetsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(OBJECT_STORAGE_ADAPTER)
    private readonly storage: StorageAdapter,
  ) {}

  async createImageAsset(dto: CreateImageAssetDto) {
    this.validateCreateImageAssetDto(dto);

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
        provider: storedRef.provider,
        bucketGroup: asset.bucketGroup,
        bucketName: storedRef.bucketName,
        region: storedRef.region,
        objectKey: asset.objectKey,
        publicUrl: storedRef.publicUrl,
      },
    };
  }

  private validateCreateImageAssetDto(dto: CreateImageAssetDto) {
    if (!dto || typeof dto !== 'object') {
      throw new BadRequestException('IMAGE_ASSET_BODY_REQUIRED');
    }

    const allowedVariantTypes = ['compressed_recognition', 'original_source', 'demo_asset'];
    const allowedSourceTypes = ['camera', 'album', 'demo'];

    if (dto.variantType && !allowedVariantTypes.includes(dto.variantType)) {
      throw new BadRequestException('INVALID_IMAGE_VARIANT_TYPE');
    }

    if (dto.sourceType && !allowedSourceTypes.includes(dto.sourceType)) {
      throw new BadRequestException('INVALID_IMAGE_SOURCE_TYPE');
    }
  }
}
