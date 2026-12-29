import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CandidatesModule } from '../candidates/candidates.module';
import { DetailsController } from './controllers/details.controller';

@Module({
  imports: [AuthModule, CandidatesModule],
  controllers: [DetailsController],
})
export class DetailsModule {}
