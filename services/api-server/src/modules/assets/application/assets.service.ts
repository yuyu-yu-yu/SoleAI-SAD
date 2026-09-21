import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../persistence/prisma/prisma.service';
import { createId } from '../../../common/utils/id';
import { CreateImageAssetDto } from '../dto/create-image-asset.dto';
import { UploadedImageFile } from '../dto/uploaded-image-file';
import { StorageAdapter } from '../../../adapters/storage/storage-adapter.interface';
import { OBJECT_STORAGE_ADAPTER } from '../../../adapters/storage/storage.constants';

@Injectable()
export class AssetsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(OBJECT_STORAGE_ADAPTER)
    private readonly storage: StorageAdapter,
  ) {}

  async createImageAsset(dto: CreateImageAssetDto, file?: UploadedImageFile) {
    const normalizedDto = this.normalizeCreateImageAssetDto(dto);
    this.validateCreateImageAssetDto(normalizedDto);
    this.validateUploadedImageFile(file);

    const assetId = createId('asset');
    const assetGroupId = normalizedDto.assetGroupId ?? createId('asset_group');
    const variantType = normalizedDto.variantType ?? 'compressed_recognition';
    const storedRef = await this.storage.putImage({
      assetId,
      assetGroupId,
      variantType,
      content: file?.buffer,
      contentType: file?.mimetype,
      originalFilename: file?.originalname,
    });

    const asset = await this.prisma.imageAsset.create({
      data: {
        id: assetId,
        assetGroupId,
        variantType,
        isPrimaryRecognitionAsset:
          normalizedDto.isPrimaryRecognitionAsset ?? variantType === 'compressed_recognition',
        sourceType: normalizedDto.sourceType ?? 'camera',
        bucketGroup: storedRef.bucketGroup,
        objectKey: storedRef.objectKey,
        uploadStatus: file ? 'uploaded' : 'registered',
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
      fileMeta: file
        ? {
            originalName: file.originalname,
            contentType: file.mimetype,
            size: file.size,
          }
        : null,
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

  private normalizeCreateImageAssetDto(dto: CreateImageAssetDto): CreateImageAssetDto {
    if (!dto || typeof dto !== 'object') return dto;

    return {
      ...dto,
      isPrimaryRecognitionAsset: this.normalizeBoolean(dto.isPrimaryRecognitionAsset),
    };
  }

  private normalizeBoolean(value: unknown): boolean | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value === 'boolean') return value;
    if (value === 'true') return true;
    if (value === 'false') return false;
    throw new BadRequestException('INVALID_BOOLEAN_FIELD');
  }

  private validateUploadedImageFile(file?: UploadedImageFile) {
    if (!file) return;

    const allowedContentTypes = ['image/jpeg', 'image/png', 'image/webp'];
    if (!allowedContentTypes.includes(file.mimetype)) {
      throw new BadRequestException('IMAGE_FORMAT_UNSUPPORTED');
    }
  }
}
