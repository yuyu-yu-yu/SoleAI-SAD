import { Module } from '@nestjs/common';
import { MockSearchProviderService } from '../../adapters/search-provider/mock-search-provider.service';

@Module({
  providers: [MockSearchProviderService],
  exports: [MockSearchProviderService],
})
export class SearchModule {}
