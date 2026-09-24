import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FixtureMarketplaceAdapterService } from '../../adapters/marketplace/fixture-marketplace-adapter.service';
import { MarketplaceAggregateSearchProviderService } from '../../adapters/marketplace/marketplace-aggregate-search-provider.service';
import { OfficialApiMarketplaceAdapterService } from '../../adapters/marketplace/official-api-marketplace-adapter.service';
import { MockSearchProviderService } from '../../adapters/search-provider/mock-search-provider.service';
import { SEARCH_PROVIDER } from '../../adapters/search-provider/search-provider.interface';
import { SearchController } from './controllers/search.controller';

@Module({
  controllers: [SearchController],
  providers: [
    MockSearchProviderService,
    FixtureMarketplaceAdapterService,
    OfficialApiMarketplaceAdapterService,
    MarketplaceAggregateSearchProviderService,
    {
      provide: SEARCH_PROVIDER,
      inject: [ConfigService, MockSearchProviderService, MarketplaceAggregateSearchProviderService],
      useFactory: (
        config: ConfigService,
        mockProvider: MockSearchProviderService,
        marketplaceProvider: MarketplaceAggregateSearchProviderService,
      ) => {
        return config.get<string>('searchProvider') === 'marketplace' ? marketplaceProvider : mockProvider;
      },
    },
  ],
  exports: [SEARCH_PROVIDER, MockSearchProviderService, MarketplaceAggregateSearchProviderService],
})
export class SearchModule {}
