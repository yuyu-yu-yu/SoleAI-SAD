import { Controller, Get, Param } from '@nestjs/common';
import { ok } from '../../../common/dto/api-response.dto';
import { CandidatesService } from '../application/candidates.service';

@Controller('api/v1/sessions')
export class CandidatesController {
  constructor(private readonly candidatesService: CandidatesService) {}

  @Get(':sessionId/candidates')
  async getCandidates(@Param('sessionId') sessionId: string) {
    return ok(await this.candidatesService.getCurrentCandidates(sessionId));
  }
}
