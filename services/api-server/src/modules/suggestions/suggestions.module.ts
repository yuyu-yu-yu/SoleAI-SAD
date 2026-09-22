import { Module } from '@nestjs/common';
import { SuggestionsService } from './application/suggestions.service';
import { SuggestionsController } from './controllers/suggestions.controller';

@Module({
  controllers: [SuggestionsController],
  providers: [SuggestionsService],
  exports: [SuggestionsService],
})
export class SuggestionsModule {}
