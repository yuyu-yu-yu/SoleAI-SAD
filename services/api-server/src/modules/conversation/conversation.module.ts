import { Module } from '@nestjs/common';
import { PromptAssetsModule } from '../prompt-assets/prompt-assets.module';
import { ConversationContextService } from './application/conversation-context.service';
import { FilterStateService } from './application/filter-state.service';
import { ConversationController } from './controllers/conversation.controller';

@Module({
  imports: [PromptAssetsModule],
  controllers: [ConversationController],
  providers: [ConversationContextService, FilterStateService],
  exports: [ConversationContextService, FilterStateService],
})
export class ConversationModule {}
