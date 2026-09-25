import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { ApiExceptionFilter } from './common/filters/api-exception.filter';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
  });
  const config = app.get(ConfigService);
  const jsonBodyLimit = config.get<string>('jsonBodyLimit') ?? '10mb';

  app.useBodyParser('json', { limit: jsonBodyLimit });
  app.useBodyParser('urlencoded', { extended: true, limit: jsonBodyLimit });
  app.enableCors();
  app.useGlobalFilters(new ApiExceptionFilter());

  const port = config.get<number>('port') ?? 3000;
  await app.listen(port);
}

void bootstrap();
