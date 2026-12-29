import { Body, Controller, Headers, Param, Post } from '@nestjs/common';
import { ok } from '../../../common/dto/api-response.dto';
import { AuthService } from '../../auth/application/auth.service';
import { TurnsService } from '../application/turns.service';
import { CreateTurnDto } from '../dto/create-turn.dto';

@Controller('api/v1/sessions')
export class TurnsController {
  constructor(
    private readonly turnsService: TurnsService,
    private readonly auth: AuthService,
  ) {}

  @Post(':sessionId/turns')
  async createTurn(
    @Param('sessionId') sessionId: string,
    @Body() dto: CreateTurnDto,
    @Headers('authorization') authorization?: string,
  ) {
    const user = await this.auth.getUserFromAuthorization(authorization);
    return ok(
      await this.turnsService.createTurn(sessionId, dto, {
        userId: user?.userId ?? null,
      }),
    );
  }
}
