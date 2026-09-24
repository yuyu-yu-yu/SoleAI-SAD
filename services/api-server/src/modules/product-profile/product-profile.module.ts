import { Module } from '@nestjs/common';
import { MockModelAdapterService } from '../../adapters/model/mock-model-adapter.service';
import { MODEL_ADAPTER } from '../../adapters/model/model-adapter.interface';
import { OpenAiCompatibleModelAdapterService } from '../../adapters/model/openai-compatible-model-adapter.service';
import { AssetsModule } from '../assets/assets.module';
import { PromptAssetsModule } from '../prompt-assets/prompt-assets.module';

@Module({
  imports: [AssetsModule, PromptAssetsModule],
  providers: [
    MockModelAdapterService,
    OpenAiCompatibleModelAdapterService,
    {
      provide: MODEL_ADAPTER,
      useFactory: (
        mockModel: MockModelAdapterService,
        realModel: OpenAiCompatibleModelAdapterService,
      ) => {
        const visionProvider = process.env.VISION_PROVIDER ?? process.env.MODEL_PROVIDER;
        const chatProvider = process.env.CHAT_PROVIDER ?? process.env.MODEL_PROVIDER;
        const hasNumberedModelConfig =
          Boolean(process.env.MODEL_2 && process.env.BASE_URL_2 && process.env.OPENAI_API_KEY_2) ||
          Boolean(process.env.MODEL_3 && process.env.BASE_URL_3 && process.env.OPENAI_API_KEY_3);

        if (
          visionProvider === 'mock' &&
          chatProvider === 'mock' &&
          !hasNumberedModelConfig
        ) {
          return mockModel;
        }

        return realModel;
      },
      inject: [MockModelAdapterService, OpenAiCompatibleModelAdapterService],
    },
  ],
  exports: [MockModelAdapterService, MODEL_ADAPTER],
})
export class ProductProfileModule {}
