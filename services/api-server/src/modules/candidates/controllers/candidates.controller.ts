import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { ok } from '../../../common/dto/api-response.dto';
import { CandidatesService } from '../application/candidates.service';
import { MoreCandidatesDto } from '../dto/more-candidates.dto';

@Controller('api/v1/sessions')
export class CandidatesController {
  constructor(private readonly candidatesService: CandidatesService) {}

  @Get(':sessionId/candidates')
  async getCandidates(@Param('sessionId') sessionId: string) {
    return ok(await this.candidatesService.getCurrentCandidates(sessionId));
  }

  @Post(':sessionId/candidates/more')
  async getMoreCandidates(
    @Param('sessionId') sessionId: string,
    @Body() dto: MoreCandidatesDto,
  ) {
    return ok(await this.candidatesService.getMoreCandidates(sessionId, dto ?? {}));
  }
}
