import { Module } from '@nestjs/common';
import { AssetsModule } from '../assets/assets.module';
import { ProductProfileModule } from '../product-profile/product-profile.module';
import { ProductPoolController } from './controllers/product-pool.controller';
import { AnnSearchService } from './application/ann-search.service';
import { HashEmbeddingProviderService } from './application/hash-embedding-provider.service';
import { LocalProductSearchProviderService } from './application/local-product-search-provider.service';
import { ProductPoolService } from './application/product-pool.service';

@Module({
  imports: [AssetsModule, ProductProfileModule],
  controllers: [ProductPoolController],
  providers: [
    ProductPoolService,
    HashEmbeddingProviderService,
    AnnSearchService,
    LocalProductSearchProviderService,
  ],
  exports: [
    ProductPoolService,
    HashEmbeddingProviderService,
    AnnSearchService,
    LocalProductSearchProviderService,
  ],
})
export class ProductPoolModule {}
