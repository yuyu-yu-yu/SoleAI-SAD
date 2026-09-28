import { Module } from '@nestjs/common';
import { AssetsModule } from '../assets/assets.module';
import { AuthModule } from '../auth/auth.module';
import { ProductProfileModule } from '../product-profile/product-profile.module';
import { ProductPoolModule } from '../product-pool/product-pool.module';
import { SearchModule } from '../search/search.module';
import { FallbackModule } from '../fallback/fallback.module';
import { CandidatesModule } from '../candidates/candidates.module';
import { UserMemoryModule } from '../user-memory/user-memory.module';
import { SessionsService } from './application/sessions.service';
import { SearchEventsService } from './application/search-events.service';
import { QueryImagePreprocessService } from './application/query-image-preprocess.service';
import { SessionsController } from './controllers/sessions.controller';

@Module({
  imports: [
    AuthModule,
    AssetsModule,
    ProductProfileModule,
    ProductPoolModule,
    SearchModule,
    FallbackModule,
    CandidatesModule,
    UserMemoryModule,
  ],
  controllers: [SessionsController],
  providers: [SessionsService, SearchEventsService, QueryImagePreprocessService],
  exports: [SessionsService],
})
export class SessionsModule {}
