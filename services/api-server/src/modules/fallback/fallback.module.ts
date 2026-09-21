import { Module } from '@nestjs/common';
import { FallbackService } from './application/fallback.service';

@Module({
  providers: [FallbackService],
  exports: [FallbackService],
})
export class FallbackModule {}
