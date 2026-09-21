import { Module } from '@nestjs/common';
import { MockModelAdapterService } from '../../adapters/model/mock-model-adapter.service';

@Module({
  providers: [MockModelAdapterService],
  exports: [MockModelAdapterService],
})
export class ProductProfileModule {}
