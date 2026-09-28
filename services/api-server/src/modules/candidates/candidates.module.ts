import { Module } from '@nestjs/common';
import { SearchModule } from '../search/search.module';
import { CandidatesService } from './application/candidates.service';
import { CandidatesController } from './controllers/candidates.controller';

@Module({
  imports: [SearchModule],
  controllers: [CandidatesController],
  providers: [CandidatesService],
  exports: [CandidatesService],
})
export class CandidatesModule {}
