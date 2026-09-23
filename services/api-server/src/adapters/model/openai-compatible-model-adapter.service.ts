import { Inject, Injectable, InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../persistence/prisma/prisma.service';
import { StorageAdapter } from '../storage/storage-adapter.interface';
import { OBJECT_STORAGE_ADAPTER } from '../storage/storage.constants';
import {
  CandidateVisualVerificationInput,
  ModelAdapter,
  ProductProfileResult,
  ProductTagInput,
  ProductTagResult,
} from './model-adapter.interface';
import { MockModelAdapterService } from './mock-model-adapter.service';

type ChatMessage =
  | { role: 'system' | 'assistant'; content: string }
  | {
      role: 'user';
      content:
        | string
        | Array<
            | { type: 'text'; text: string }
            | { type: 'image_url'; image_url: { url: string } }
          >;
    };

interface ChatCompletionOptions {
  baseUrl: string;
  apiKey: string;
  modelName: string;
  messages: ChatMessage[];
  maxTokens?: number;
}

@Injectable()
export class OpenAiCompatibleModelAdapterService implements ModelAdapter {
  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    @Inject(OBJECT_STORAGE_ADAPTER)
    private readonly storage: StorageAdapter,
    private readonly fallback: MockModelAdapterService,
  ) {}

  async identifyShoe(input: { assetId: string }): Promise<ProductProfileResult> {
    const vision = this.resolveVisionConfig();
    if (!vision) return this.fallback.identifyShoe(input);

    const imageUrl = await this.getImageUrlForAsset(input.assetId);
    if (!imageUrl || imageUrl.startsWith('mock://')) return this.fallback.identifyShoe(input);

    const result = await this.callJsonCompletion({
      ...vision,
      maxTokens: 900,
      messages: [
        {
          role: 'system',
          content:
            'You identify shoe products from images. Return strict JSON only. Do not invent fields.',
        },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text:
                'Identify the shoe in this image. Output JSON with: category, brand, modelLine, colorFamily, colorway, shoeType, size, color, styleTags, sceneTags, keywords, confidence. Use null for unknown. category must be a shoe subcategory.',
            },
            { type: 'image_url', image_url: { url: imageUrl } },
          ],
        },
      ],
    });

    return this.normalizeProfileResult(result, 'vision_user_image');
  }

  async parseRefineMessage(input: { message: string }) {
    const chat = this.resolveChatConfig();
    if (!chat) return this.fallback.parseRefineMessage(input);

    const result = await this.callJsonCompletion({
      ...chat,
      maxTokens: 500,
      messages: [
        {
          role: 'system',
          content:
            'Parse shopping filter text into controlled JSON only. Allowed fields: priceMin, priceMax, platformsInclude, platformsExclude, stockOnly, urgentDeliveryPreferred, timeConstraintDays, color, brand, sortRule.',
        },
        { role: 'user', content: input.message },
      ],
    });

    return {
      ...this.fallback.parseFilterFromText(input.message),
      ...this.sanitizeFilter(result),
    };
  }

  async tagProduct(input: ProductTagInput): Promise<ProductTagResult> {
    const vision = this.resolveVisionConfig();
    if (!vision) return this.fallback.tagProduct(input);

    const prompt = [
      `Title: ${input.title}`,
      `Platform: ${input.platform ?? 'unknown'}`,
      `Brand hint: ${input.brandHint ?? 'unknown'}`,
      'Return JSON with: category, brand, modelLine, colorFamily, colorway, shoeType, keywords, confidence.',
    ].join('\n');

    const usableImageUrl = input.imageUrl && !input.imageUrl.startsWith('mock://') ? input.imageUrl : null;
    const content: ChatMessage['content'] = usableImageUrl
      ? [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: usableImageUrl } },
        ]
      : prompt;

    const result = await this.callJsonCompletion({
      ...vision,
      maxTokens: 800,
      messages: [
        {
          role: 'system',
          content:
            'You tag shoe product catalog entries. Return strict JSON only. Keep modelLine stable and concise.',
        },
        { role: 'user', content },
      ],
    });

    return this.normalizeTagResult(result, input);
  }

  async verifyCandidateVisualMatch(input: CandidateVisualVerificationInput) {
    const vision = this.resolveVisionConfig();
    if (!vision || !input.candidate.imageUrl || input.candidate.imageUrl.startsWith('mock://')) {
      return this.fallback.verifyCandidateVisualMatch(input);
    }

    const result = await this.callJsonCompletion({
      ...vision,
      maxTokens: 400,
      messages: [
        {
          role: 'system',
          content:
            'Decide whether a candidate shoe is the same product as the query profile. Return JSON only.',
        },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                task: 'same_shoe_verification',
                queryProfile: input.queryProfile,
                candidate: input.candidate,
                output: {
                  sameProduct: 'boolean',
                  sameColorway: 'boolean',
                  confidence: 'number 0-1',
                },
              }),
            },
            { type: 'image_url', image_url: { url: input.candidate.imageUrl } },
          ],
        },
      ],
    });

    return {
      sameProduct: result.sameProduct === true,
      sameColorway: result.sameColorway === true,
      confidence: this.toNumber(result.confidence, 0),
      raw: { provider: 'openai_compatible_vision', result },
    };
  }

  private resolveVisionConfig() {
    const provider = this.config.get<string>('modelProviders.vision.provider');
    const baseUrl = this.config.get<string>('modelProviders.vision.baseUrl');
    const modelName = this.config.get<string>('modelProviders.vision.modelName');
    const apiKey = this.config.get<string>('modelProviders.vision.apiKey');
    if (!provider || provider === 'mock' || !baseUrl || !modelName || !apiKey) return null;
    return { baseUrl, modelName, apiKey };
  }

  private resolveChatConfig() {
    const provider = this.config.get<string>('modelProviders.chat.provider');
    const baseUrl = this.config.get<string>('modelProviders.chat.baseUrl');
    const modelName = this.config.get<string>('modelProviders.chat.modelName');
    const apiKey = this.config.get<string>('modelProviders.chat.apiKey');
    if (!provider || provider === 'mock' || !baseUrl || !modelName || !apiKey) return null;
    return { baseUrl, modelName, apiKey };
  }

  private async getImageUrlForAsset(assetId: string) {
    const asset = await this.prisma.imageAsset.findUnique({ where: { id: assetId } });
    if (!asset) return null;
    if (asset.uploadStatus !== 'uploaded') return null;
    return this.storage.getSignedReadUrl?.({
      bucketGroup: asset.bucketGroup,
      objectKey: asset.objectKey,
      expiresSeconds: 900,
    });
  }

  private async callJsonCompletion(options: ChatCompletionOptions) {
    const endpoint = `${options.baseUrl.replace(/\/+$/g, '')}/chat/completions`;
    const requestBody = {
      model: options.modelName,
      messages: options.messages,
      response_format: { type: 'json_object' },
      temperature: 0,
      max_tokens: options.maxTokens ?? 800,
    };
    let response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok && response.status >= 400 && response.status < 500) {
      const { response_format: _responseFormat, ...bodyWithoutResponseFormat } = requestBody;
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(bodyWithoutResponseFormat),
      });
    }

    if (!response.ok) {
      throw new InternalServerErrorException('MODEL_PROVIDER_REQUEST_FAILED');
    }

    const payload = (await response.json()) as Record<string, unknown>;
    const content = this.extractAssistantContent(payload);
    return this.parseJsonObject(content);
  }

  private extractAssistantContent(payload: Record<string, unknown>) {
    const choices = payload.choices;
    if (!Array.isArray(choices) || choices.length === 0) {
      throw new InternalServerErrorException('MODEL_PROVIDER_EMPTY_RESPONSE');
    }
    const first = choices[0] as Record<string, unknown>;
    const message = first.message as Record<string, unknown> | undefined;
    const content = message?.content;
    if (typeof content !== 'string') {
      throw new InternalServerErrorException('MODEL_PROVIDER_INVALID_RESPONSE');
    }
    return content;
  }

  private parseJsonObject(content: string) {
    const trimmed = content.trim().replace(/^```json\s*/i, '').replace(/```$/i, '');
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new InternalServerErrorException('MODEL_PROVIDER_JSON_OBJECT_REQUIRED');
    }
    return parsed as Record<string, unknown>;
  }

  private normalizeProfileResult(raw: Record<string, unknown>, source: string): ProductProfileResult {
    const tag = this.normalizeTagLike(raw);
    return {
      category: tag.category ?? 'running_shoes',
      brand: tag.brand,
      modelLine: tag.modelLine,
      colorFamily: tag.colorFamily,
      colorway: tag.colorway,
      shoeType: tag.shoeType,
      size: this.toStringOrNull(raw.size),
      color: this.toStringOrNull(raw.color) ?? tag.colorFamily,
      styleTags: this.toStringArray(raw.styleTags),
      sceneTags: this.toStringArray(raw.sceneTags),
      keywords: tag.keywords.length > 0 ? tag.keywords : ['shoe'],
      confidence: tag.confidence,
      raw: { provider: 'openai_compatible_vision', source, raw },
    };
  }

  private normalizeTagResult(raw: Record<string, unknown>, input: ProductTagInput): ProductTagResult {
    const tag = this.normalizeTagLike(raw);
    const fallbackTag = this.fallback.inferShoeTags(input.title, input.brandHint ?? null);
    return {
      category: tag.category ?? fallbackTag.category,
      brand: tag.brand ?? fallbackTag.brand,
      modelLine: tag.modelLine ?? fallbackTag.modelLine,
      colorFamily: tag.colorFamily ?? fallbackTag.colorFamily,
      colorway: tag.colorway ?? fallbackTag.colorway,
      shoeType: tag.shoeType ?? fallbackTag.shoeType,
      keywords: tag.keywords.length > 0 ? tag.keywords : [input.title],
      confidence: tag.confidence,
      raw: { provider: 'openai_compatible_vision', raw },
    };
  }

  private normalizeTagLike(raw: Record<string, unknown>) {
    return {
      category: this.toStringOrNull(raw.category),
      brand: this.toStringOrNull(raw.brand),
      modelLine: this.toStringOrNull(raw.modelLine),
      colorFamily: this.toStringOrNull(raw.colorFamily),
      colorway: this.toStringOrNull(raw.colorway),
      shoeType: this.toStringOrNull(raw.shoeType),
      keywords: this.toStringArray(raw.keywords),
      confidence: this.toNumber(raw.confidence, 0.5),
    };
  }

  private sanitizeFilter(raw: Record<string, unknown>) {
    return {
      priceMin: this.toStringOrNull(raw.priceMin),
      priceMax: this.toStringOrNull(raw.priceMax),
      platformsInclude: this.toStringArray(raw.platformsInclude),
      platformsExclude: this.toStringArray(raw.platformsExclude),
      stockOnly: raw.stockOnly === true,
      urgentDeliveryPreferred: raw.urgentDeliveryPreferred === true,
      timeConstraintDays: this.toOptionalNumber(raw.timeConstraintDays),
      color: this.toStringOrNull(raw.color),
      brand: this.toStringOrNull(raw.brand),
      sortRule: this.toStringOrNull(raw.sortRule) ?? 'relevance_desc',
    };
  }

  private toStringOrNull(value: unknown) {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
  }

  private toStringArray(value: unknown) {
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  }

  private toNumber(value: unknown, fallback: number) {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  }

  private toOptionalNumber(value: unknown) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }
}
