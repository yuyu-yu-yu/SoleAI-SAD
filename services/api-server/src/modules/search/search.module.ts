import { Module } from '@nestjs/common';
import { MockSearchProviderService } from '../../adapters/search-provider/mock-search-provider.service';
import { SEARCH_PROVIDER } from '../../adapters/search-provider/search-provider.interface';
import { ProductPoolModule } from '../product-pool/product-pool.module';
import { LocalProductSearchProviderService } from '../product-pool/application/local-product-search-provider.service';

@Module({
  imports: [ProductPoolModule],
  providers: [
    MockSearchProviderService,
    {
      provide: SEARCH_PROVIDER,
      useFactory: (
        mockSearch: MockSearchProviderService,
        localProductPoolSearch: LocalProductSearchProviderService,
      ) => {
        const provider = process.env.PRODUCT_DATA_PROVIDER ?? process.env.SEARCH_PROVIDER ?? 'mock';
        return provider === 'local_product_pool' ? localProductPoolSearch : mockSearch;
      },
      inject: [MockSearchProviderService, LocalProductSearchProviderService],
    },
  ],
  exports: [MockSearchProviderService, SEARCH_PROVIDER],
})
export class SearchModule {}
