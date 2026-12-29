import { HandoffService } from '../application/handoff.service';
import { Controller, Get, Headers, Param, Post, HttpCode } from '@nestjs/common';
import { ok } from '../../../common/dto/api-response.dto';
import { AuthService } from '../../auth/application/auth.service';
import { CandidatesService } from '../../candidates/application/candidates.service';

@Controller('api/v1/candidates')
export class DetailsController {
  constructor(
    private readonly candidatesService: CandidatesService,
    private readonly handoff: HandoffService,
    private readonly auth: AuthService,
  ) {}

  @Post(':candidateItemId/handoff')
  @HttpCode(200)
  async checkHandoff(
    @Param('candidateItemId') candidateItemId: string,
    @Headers('authorization') authorization?: string,
  ) {
    const user = await this.auth.getUserFromAuthorization(authorization);
    return ok(await this.handoff.check(candidateItemId, user?.userId ?? null));
  }

  @Get(':candidateItemId')
  async getCandidateDetail(
    @Param('candidateItemId') candidateItemId: string,
    @Headers('authorization') authorization?: string,
  ) {
    const user = await this.auth.getUserFromAuthorization(authorization);
    return ok(
      await this.candidatesService.getCandidateDetail(candidateItemId, {
        userId: user?.userId ?? null,
      }),
    );
  }
}
