import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Post,
} from '@nestjs/common';
import { ok } from '../../../common/dto/api-response.dto';
import { AuthService } from '../../auth/application/auth.service';
import { CandidatesService } from '../application/candidates.service';
import { MoreCandidatesDto } from '../dto/more-candidates.dto';
import { ShortlistCandidateDto } from '../dto/shortlist-candidate.dto';

@Controller('api/v1/sessions')
export class CandidatesController {
  constructor(
    private readonly candidatesService: CandidatesService,
    private readonly auth: AuthService,
  ) {}

  @Get(':sessionId/candidates')
  async getCandidates(
    @Param('sessionId') sessionId: string,
    @Headers('authorization') authorization?: string,
  ) {
    const user = await this.auth.getUserFromAuthorization(authorization);
    return ok(
      await this.candidatesService.getCurrentCandidates(sessionId, {
        userId: user?.userId ?? null,
      }),
    );
  }

  @Post(':sessionId/candidates/more')
  async getMoreCandidates(
    @Param('sessionId') sessionId: string,
    @Body() dto: MoreCandidatesDto,
    @Headers('authorization') authorization?: string,
  ) {
    const user = await this.auth.getUserFromAuthorization(authorization);
    return ok(
      await this.candidatesService.getMoreCandidates(sessionId, dto ?? {}, {
        userId: user?.userId ?? null,
      }),
    );
  }

  @Get(':sessionId/cart')
  async getSessionCart(
    @Param('sessionId') sessionId: string,
    @Headers('authorization') authorization?: string,
  ) {
    const user = await this.auth.getUserFromAuthorization(authorization);
    return ok(
      await this.candidatesService.getSessionCart(sessionId, {
        userId: user?.userId ?? null,
      }),
    );
  }

  @Post(':sessionId/candidates/:candidateItemId/shortlist')
  async shortlistCandidate(
    @Param('sessionId') sessionId: string,
    @Param('candidateItemId') candidateItemId: string,
    @Body() dto: ShortlistCandidateDto,
    @Headers('authorization') authorization?: string,
  ) {
    const user = await this.auth.getUserFromAuthorization(authorization);
    return ok(
      await this.candidatesService.shortlistCandidate(
        sessionId,
        candidateItemId,
        dto ?? {},
        { userId: user?.userId ?? null },
      ),
    );
  }

  @Delete(':sessionId/cart/:candidateItemId')
  async removeFromSessionCart(
    @Param('sessionId') sessionId: string,
    @Param('candidateItemId') candidateItemId: string,
    @Headers('authorization') authorization?: string,
  ) {
    const user = await this.auth.getUserFromAuthorization(authorization);
    return ok(
      await this.candidatesService.removeFromSessionCart(
        sessionId,
        candidateItemId,
        { userId: user?.userId ?? null },
      ),
    );
  }
}
