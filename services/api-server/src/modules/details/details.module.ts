import { HandoffService, SellerGateway } from './application/handoff.service';
import { ProductPoolModule } from '../product-pool/product-pool.module';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CandidatesModule } from '../candidates/candidates.module';
import { DetailsController } from './controllers/details.controller';

@Module({
  imports: [AuthModule, CandidatesModule, ProductPoolModule],
  providers: [HandoffService, SellerGateway],
  controllers: [DetailsController],
})
export class DetailsModule {}
