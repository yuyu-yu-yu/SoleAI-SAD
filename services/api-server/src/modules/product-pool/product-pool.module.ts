import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AssetsModule } from '../assets/assets.module';
import { ProductProfileModule } from '../product-profile/product-profile.module';
import { ProductPoolController } from './controllers/product-pool.controller';
import { AnnSearchService } from './application/ann-search.service';
import { EMBEDDING_PROVIDER } from './application/embedding.constants';
import { EmbeddingProvider } from './application/embedding-provider.interface';
import { HashEmbeddingProviderService } from './application/hash-embedding-provider.service';
import { LocalProductSearchProviderService } from './application/local-product-search-provider.service';
import { ProductPoolService } from './application/product-pool.service';
import { VolcengineDoubaoEmbeddingProviderService } from './application/volcengine-doubao-embedding-provider.service';

@Module({
  imports: [AssetsModule, ProductProfileModule],
  controllers: [ProductPoolController],
  providers: [
    ProductPoolService,
    HashEmbeddingProviderService,
    VolcengineDoubaoEmbeddingProviderService,
    {
      provide: EMBEDDING_PROVIDER,
      inject: [
        ConfigService,
        HashEmbeddingProviderService,
        VolcengineDoubaoEmbeddingProviderService,
      ],
      useFactory: (
        config: ConfigService,
        hashProvider: HashEmbeddingProviderService,
        doubaoProvider: VolcengineDoubaoEmbeddingProviderService,
      ): EmbeddingProvider => {
        const provider = config.get<string>('embedding.provider') ?? 'hash';
        const allowMockProviders = config.get<boolean>('runtime.allowMockProviders') === true;
        if (provider === 'volcengine_doubao_vision') return doubaoProvider;
        if (provider === 'hash' && allowMockProviders) return hashProvider;
        if (provider === 'hash') {
          throw new Error('HASH_EMBEDDING_PROVIDER_DISABLED_OUTSIDE_DEV');
        }
        throw new Error(`UNSUPPORTED_EMBEDDING_PROVIDER:${provider}`);
      },
    },
    AnnSearchService,
    LocalProductSearchProviderService,
  ],
  exports: [
    ProductPoolService,
    EMBEDDING_PROVIDER,
    HashEmbeddingProviderService,
    AnnSearchService,
    LocalProductSearchProviderService,
  ],
})
export class ProductPoolModule {}
