import { Module } from '@nestjs/common';
import { ProductProfileModule } from '../product-profile/product-profile.module';
import { SearchModule } from '../search/search.module';
import { FallbackModule } from '../fallback/fallback.module';
import { SessionsService } from './application/sessions.service';
import { SessionsController } from './controllers/sessions.controller';

@Module({
  imports: [ProductProfileModule, SearchModule, FallbackModule],
  controllers: [SessionsController],
  providers: [SessionsService],
  exports: [SessionsService],
})
export class SessionsModule {}
