import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { UserMemoryExtractionService } from './application/user-memory-extraction.service';
import { UserMemoryContextService } from './application/user-memory-context.service';
import { UserMemoryService } from './application/user-memory.service';
import { UserProfileSchemaRegistryService } from './application/user-profile-schema-registry.service';
import { LocalPreferencesController, UserMemoryController } from './controllers/user-memory.controller';

@Module({
  imports: [AuthModule],
  controllers: [UserMemoryController, LocalPreferencesController],
  providers: [
    UserMemoryService,
    UserMemoryContextService,
    UserMemoryExtractionService,
    UserProfileSchemaRegistryService,
  ],
  exports: [UserMemoryService, UserMemoryContextService, UserMemoryExtractionService],
})
export class UserMemoryModule {}
