import { Body, Controller, Get, Headers, Param, Post } from '@nestjs/common';
import { ok } from '../../../common/dto/api-response.dto';
import { AuthService } from '../../auth/application/auth.service';
import { SessionsService } from '../application/sessions.service';
import { CreateSessionDto } from '../dto/create-session.dto';

@Controller('api/v1/sessions')
export class SessionsController {
  constructor(
    private readonly sessionsService: SessionsService,
    private readonly auth: AuthService,
  ) {}

  @Post()
  async createSession(@Body() dto: CreateSessionDto, @Headers('authorization') authorization?: string) {
    const user = await this.auth.getUserFromAuthorization(authorization);
    return ok(await this.sessionsService.createSession(dto, { userId: user?.userId ?? null }));
  }

  @Get(':sessionId')
  async getSession(@Param('sessionId') sessionId: string) {
    return ok(await this.sessionsService.getSession(sessionId));
  }
}
