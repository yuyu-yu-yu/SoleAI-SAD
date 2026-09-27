import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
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
        config: ConfigService,
        mockModel: MockModelAdapterService,
        realModel: OpenAiCompatibleModelAdapterService,
      ) => {
        const allowMockProviders = config.get<boolean>('runtime.allowMockProviders') === true;
        const visionProvider = config.get<string>('modelProviders.vision.provider');
        const chatProvider = config.get<string>('modelProviders.chat.provider');
        const hasNumberedModelConfig =
          Boolean(process.env.MODEL_2 && process.env.BASE_URL_2 && process.env.OPENAI_API_KEY_2) ||
          Boolean(process.env.MODEL_3 && process.env.BASE_URL_3 && process.env.OPENAI_API_KEY_3);

        if (
          visionProvider === 'mock' &&
          chatProvider === 'mock' &&
          !hasNumberedModelConfig
        ) {
          if (!allowMockProviders) {
            throw new Error('MOCK_MODEL_PROVIDER_DISABLED_OUTSIDE_DEV');
          }
          return mockModel;
        }

        return realModel;
      },
      inject: [ConfigService, MockModelAdapterService, OpenAiCompatibleModelAdapterService],
    },
  ],
  exports: [MockModelAdapterService, MODEL_ADAPTER],
})
export class ProductProfileModule {}
