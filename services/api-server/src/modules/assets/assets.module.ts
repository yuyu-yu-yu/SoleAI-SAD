import { Module } from '@nestjs/common';
import { MockStorageAdapterService } from '../../adapters/storage/mock-storage-adapter.service';
import { AssetsService } from './application/assets.service';
import { AssetsController } from './controllers/assets.controller';

@Module({
  controllers: [AssetsController],
  providers: [AssetsService, MockStorageAdapterService],
})
export class AssetsModule {}
