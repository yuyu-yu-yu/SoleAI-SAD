import { Module } from '@nestjs/common';
import { MockStorageAdapterService } from '../../adapters/storage/mock-storage-adapter.service';
import { TencentCosStorageAdapterService } from '../../adapters/storage/tencent-cos-storage-adapter.service';
import { OBJECT_STORAGE_ADAPTER } from '../../adapters/storage/storage.constants';
import { AssetsService } from './application/assets.service';
import { AssetsController } from './controllers/assets.controller';

@Module({
  controllers: [AssetsController],
  providers: [
    AssetsService,
    MockStorageAdapterService,
    TencentCosStorageAdapterService,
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
  exports: [AssetsService, OBJECT_STORAGE_ADAPTER],
})
export class AssetsModule {}
