import { Module } from '@nestjs/common';
import { MockStorageAdapterService } from '../../adapters/storage/mock-storage-adapter.service';
import { TencentCosStorageAdapterService } from '../../adapters/storage/tencent-cos-storage-adapter.service';
import { OBJECT_STORAGE_ADAPTER } from '../../adapters/storage/storage.constants';
import { AssetsService } from './application/assets.service';
import { IMAGE_ASSET_ADAPTER } from './application/image-asset-adapter.interface';
import { StandardImageAssetAdapterService } from './application/standard-image-asset-adapter.service';
import { AssetsController } from './controllers/assets.controller';

@Module({
  controllers: [AssetsController],
  providers: [
    AssetsService,
    StandardImageAssetAdapterService,
    MockStorageAdapterService,
    TencentCosStorageAdapterService,
    {
      provide: IMAGE_ASSET_ADAPTER,
      useExisting: StandardImageAssetAdapterService,
    },
    {
      provide: OBJECT_STORAGE_ADAPTER,
      useFactory: (
        mockStorage: MockStorageAdapterService,
        tencentCosStorage: TencentCosStorageAdapterService,
      ) => {
        return process.env.OBJECT_STORAGE_PROVIDER === 'mock' ? mockStorage : tencentCosStorage;
      },
      inject: [MockStorageAdapterService, TencentCosStorageAdapterService],
    },
  ],
  exports: [AssetsService, IMAGE_ASSET_ADAPTER, OBJECT_STORAGE_ADAPTER],
})
export class AssetsModule {}
