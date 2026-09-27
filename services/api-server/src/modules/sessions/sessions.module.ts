import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ProductProfileModule } from '../product-profile/product-profile.module';
import { SearchModule } from '../search/search.module';
import { FallbackModule } from '../fallback/fallback.module';
import { UserMemoryModule } from '../user-memory/user-memory.module';
import { SessionsService } from './application/sessions.service';
import { SearchEventsService } from './application/search-events.service';
import { SessionsController } from './controllers/sessions.controller';

@Module({
  imports: [AuthModule, ProductProfileModule, SearchModule, FallbackModule, UserMemoryModule],
  controllers: [SessionsController],
  providers: [SessionsService, SearchEventsService],
  exports: [SessionsService],
})
export class SessionsModule {}
