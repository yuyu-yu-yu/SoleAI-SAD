import { Module } from '@nestjs/common';
import { ProductProfileModule } from '../product-profile/product-profile.module';
import { SearchModule } from '../search/search.module';
import { FallbackModule } from '../fallback/fallback.module';
import { TurnsService } from './application/turns.service';
import { TurnsController } from './controllers/turns.controller';

@Module({
  imports: [ProductProfileModule, SearchModule, FallbackModule],
  controllers: [TurnsController],
  providers: [TurnsService],
})
export class TurnsModule {}
