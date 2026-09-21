import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { ok } from '../../../common/dto/api-response.dto';
import { SessionsService } from '../application/sessions.service';
import { CreateSessionDto } from '../dto/create-session.dto';

@Controller('api/v1/sessions')
export class SessionsController {
  constructor(private readonly sessionsService: SessionsService) {}

  @Post()
  async createSession(@Body() dto: CreateSessionDto) {
    return ok(await this.sessionsService.createSession(dto));
  }

  @Get(':sessionId')
  async getSession(@Param('sessionId') sessionId: string) {
    return ok(await this.sessionsService.getSession(sessionId));
  }
}
