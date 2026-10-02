import { Inject, Injectable } from '@nestjs/common';
import {
  ConversationIntent,
  ConversationTurnParseInput,
  ConversationTurnParseResult,
  MODEL_ADAPTER,
  ModelAdapter,
} from '../../../adapters/model/model-adapter.interface';
import { ConversationIntentAdapter } from './conversation-intent-adapter.interface';

const INTENTS: ConversationIntent[] = [
  'refine_filter',
  'reset_filter',
  'ask_clarification',
  'compare_candidates',
  'explain_result',
  'shopping_advice',
  'general_chat',
];

const FILTER_INTENTS = new Set<ConversationIntent>(['refine_filter', 'reset_filter']);

@Injectable()
export class StandardConversationIntentAdapterService implements ConversationIntentAdapter {
  constructor(
    @Inject(MODEL_ADAPTER)
    private readonly model: ModelAdapter,
  ) {}

  async parseTurn(input: ConversationTurnParseInput): Promise<ConversationTurnParseResult> {
    const parsed = this.guardParsedTurn(input, await this.parseWithFallback(input));
    return {
      intent: this.toIntent(parsed.intent),
      filterPatch: this.toRecord(parsed.filterPatch),
      filterRemove: this.toStringArray(parsed.filterRemove),
      shouldResetPreviousFilters: parsed.shouldResetPreviousFilters === true,
      assistantMessage: this.toAssistantMessage(parsed.assistantMessage, parsed.intent),
      confidence: this.toConfidence(parsed.confidence),
      raw: this.toRecord(parsed.raw),
    };
  }

  private async parseWithFallback(
    input: ConversationTurnParseInput,
  ): Promise<ConversationTurnParseResult> {
    try {
      return await this.model.parseConversationTurn(input);
    } catch (error) {
      const filterPatch = this.extractFilterPatch(input.latestUserMessage);
      if (this.isProductSearchRequest(input.latestUserMessage)) {
        return {
          intent: 'refine_filter',
          filterPatch,
          filterRemove: [],
          shouldResetPreviousFilters: false,
          assistantMessage: this.buildFallbackAssistantMessage(filterPatch),
          confidence: Object.keys(filterPatch).length > 0 ? 0.66 : 0.56,
          raw: {
            provider: 'local_conversation_fallback',
            reason: error instanceof Error ? error.message : 'MODEL_PARSE_FAILED',
            localClassifier: 'product_search_request',
          },
        };
      }
      const localIntent = this.classifyLocalIntent(input.latestUserMessage);
      if (localIntent && Object.keys(filterPatch).length === 0) {
        return {
          intent: localIntent,
          filterPatch: {},
          filterRemove: [],
          shouldResetPreviousFilters: false,
          assistantMessage: this.buildNonFilterAssistantMessage(localIntent, input),
          confidence: 0.58,
          raw: {
            provider: 'local_conversation_fallback',
            reason: error instanceof Error ? error.message : 'MODEL_PARSE_FAILED',
            localClassifier: localIntent,
          },
        };
      }
      return {
        intent: 'refine_filter',
        filterPatch,
        filterRemove: [],
        shouldResetPreviousFilters: false,
        assistantMessage: this.buildFallbackAssistantMessage(filterPatch),
        confidence: Object.keys(filterPatch).length > 0 ? 0.62 : 0.38,
        raw: {
          provider: 'local_conversation_fallback',
          reason: error instanceof Error ? error.message : 'MODEL_PARSE_FAILED',
        },
      };
    }
  }

  private guardParsedTurn(
    input: ConversationTurnParseInput,
    parsed: ConversationTurnParseResult,
  ): ConversationTurnParseResult {
    const message = input.latestUserMessage;
    const intent = this.toIntent(parsed.intent);
    const filterPatch = this.toRecord(parsed.filterPatch);
    const localPatch = this.extractFilterPatch(message);
    const hasPatch = Object.keys(filterPatch).length > 0;
    const hasLocalPatch = Object.keys(localPatch).length > 0;
    const localIntent = this.classifyLocalIntent(message);
    const productSearchRequest = this.isProductSearchRequest(message);
    const explicitFilterRequest = this.isResetRequest(message)
      || this.isExplicitFilterRequest(message)
      || productSearchRequest
      || (!this.isQuestionLike(message) && hasLocalPatch);

    if (this.isResetRequest(message)) {
      return {
        ...parsed,
        intent: 'reset_filter',
        shouldResetPreviousFilters: true,
        filterPatch: hasPatch ? filterPatch : localPatch,
        assistantMessage:
          this.toOptionalAssistantMessage(parsed.assistantMessage)
          ?? this.buildFallbackAssistantMessage(hasPatch ? filterPatch : localPatch),
      };
    }

    if (
      productSearchRequest &&
      (!this.isQuestionLike(message) ||
        hasLocalPatch ||
        input.candidateSummary.length === 0)
    ) {
      const patch = hasPatch ? filterPatch : localPatch;
      return {
        ...parsed,
        intent: 'refine_filter',
        filterPatch: patch,
        assistantMessage:
          this.toOptionalAssistantMessage(parsed.assistantMessage)
          ?? this.buildFallbackAssistantMessage(patch),
      };
    }

    if (FILTER_INTENTS.has(intent)) {
      if (explicitFilterRequest) {
        return {
          ...parsed,
          intent,
          filterPatch: hasPatch ? filterPatch : localPatch,
        };
      }

      const nonFilterIntent = localIntent ?? 'shopping_advice';
      return this.toNonFilterTurn(parsed, nonFilterIntent, input);
    }

    if (!FILTER_INTENTS.has(intent) && explicitFilterRequest) {
      const patch = hasPatch ? filterPatch : localPatch;
      return {
        ...parsed,
        intent: 'refine_filter',
        filterPatch: patch,
        assistantMessage:
          this.toOptionalAssistantMessage(parsed.assistantMessage)
          ?? this.buildFallbackAssistantMessage(patch),
      };
    }

    if (!FILTER_INTENTS.has(intent)) {
      return this.toNonFilterTurn(parsed, intent, input);
    }

    if (!hasPatch && hasLocalPatch) {
      return {
        ...parsed,
        intent: 'refine_filter',
        filterPatch: localPatch,
      };
    }

    return parsed;
  }

  private toNonFilterTurn(
    parsed: ConversationTurnParseResult,
    intent: ConversationIntent,
    input: ConversationTurnParseInput,
  ): ConversationTurnParseResult {
    const safeIntent = FILTER_INTENTS.has(intent) ? 'shopping_advice' : intent;
    const assistantMessage =
      this.toOptionalAssistantMessage(parsed.assistantMessage)
      ?? this.buildNonFilterAssistantMessage(safeIntent, input);
    return {
      ...parsed,
      intent: safeIntent,
      filterPatch: {},
      filterRemove: [],
      shouldResetPreviousFilters: false,
      assistantMessage,
    };
  }

  private classifyLocalIntent(message: string): ConversationIntent | null {
    if (this.isGeneralChat(message)) return 'general_chat';
    if (/为什么|为何|原因|凭什么|怎么匹配|匹配依据|为什么推荐|why/i.test(message)) {
      return 'explain_result';
    }
    if (/对比|比较|区别|哪个|哪双|哪一个|更好|最好|compare|which/i.test(message)) {
      return 'compare_candidates';
    }
    if (
      /推荐|建议|怎么买|怎么选|值不值|值得|划算|性价比|适合|尺码|鞋码|偏大|偏小|脚宽|通勤|跑步|篮球|穿搭|避坑|靠谱吗|真伪|质量|recommend|advice|worth/i.test(message)
    ) {
      return 'shopping_advice';
    }
    if (!this.isExplicitFilterRequest(message) && !this.isResetRequest(message)) {
      return 'general_chat';
    }
    return null;
  }

  private isGeneralChat(message: string) {
    return /^(你好|您好|嗨|哈喽|hello|hi|hey|谢谢|感谢|thanks|thank you|你是谁|你能做什么|在吗|辛苦了)[\s。！？!?]*$/i.test(
      message.trim(),
    );
  }

  private isQuestionLike(message: string) {
    return /[?？]|为什么|为何|怎么|如何|哪个|哪双|哪一个|推荐|建议|值不值|值得|适合|能不能|可不可以|好吗|行吗|靠谱吗/i.test(
      message,
    );
  }

  private isResetRequest(message: string) {
    return /重新|重置|清空|算了|从头|看所有平台|所有平台|start over|reset|clear/i.test(
      message,
    );
  }

  private isExplicitFilterRequest(message: string) {
    return /只看|仅看|筛选|过滤|限定|限制|控制在|预算|价位|不超过|低于|少于|最多|最高|以内|以下|以上|有货|现货|可拍|旗舰店|官方店|平台|淘宝|天猫|京东|得物|拼多多|抖音|排除|不要|不看|去掉|改成|换成|想看|看.*鞋|找.*鞋|搜索.*鞋|搜.*鞋|买.*鞋|按.*排序|价格优先|低价优先|好评优先|评分优先|最快|送达|到货|从低到高|从高到低|cheapest|filter|only|under|below|exclude|sort/i.test(
      message,
    );
  }

  private isProductSearchRequest(message: string) {
    if (this.isGeneralChat(message)) return false;
    return /(?:想买|要买|准备买|帮我找|找一下|搜索|搜一下|看看|看一下|换成|改成|改口|推荐一双|推荐.*鞋|买一双|只看|仅看|筛选).*(?:鞋|shoe|shoes|sneaker|Nike|耐克|Adidas|阿迪|Puma|彪马|New Balance|新百伦|Asics|亚瑟士|淘宝|天猫|京东|得物|拼多多)|(?:男鞋|女鞋|跑鞋|篮球鞋|板鞋|休闲鞋|小白鞋|sneaker|shoes)|(?:Nike|耐克|Adidas|阿迪|Puma|彪马|New Balance|新百伦|Asics|亚瑟士).*(?:预算|以内|以下|有货|现货|只看|鞋)/i.test(
      message,
    );
  }

  private extractFilterPatch(message: string): Record<string, unknown> {
    const patch: Record<string, unknown> = {};
    const priceMax = this.extractPriceMax(message);
    if (priceMax) patch.priceMax = priceMax;
    if (/有货|现货|可拍/i.test(message)) patch.stockOnly = true;
    if (/便宜|低价|价格优先|最低/i.test(message)) patch.sortRule = 'price_asc';
    if (/好评|评分|评价/i.test(message)) patch.sortRule = 'rating_desc';
    if (/送达|到货|最快/i.test(message)) patch.sortRule = 'delivery_asc';
    if (/旗舰店|官方店|官方旗舰/i.test(message)) patch.shopType = 'flagship';

    const platforms = this.extractPlatforms(message);
    if (platforms.length > 0) patch.platformsInclude = platforms;

    const brand = this.extractBrand(message);
    if (brand) patch.brand = brand;

    const color = this.extractColor(message);
    if (color) patch.color = color;

    const size = this.extractShoeSize(message);
    if (size) patch.size = size;

    return patch;
  }

  private extractPriceMax(message: string) {
    const explicitCurrency = message.match(/(?:预算|价格|价位|不超过|低于|少于|控制在|最多|最高)?\s*(\d{2,5})\s*(?:元|块|rmb|RMB|¥)/u);
    if (explicitCurrency?.[1]) return explicitCurrency[1];

    const explicitBudget = message.match(/(?:预算|价格|价位|不超过|低于|少于|控制在|最多|最高)\D{0,8}(\d{2,5})/u);
    if (explicitBudget?.[1]) return explicitBudget[1];

    const rangeLimit = message.match(/(\d{3,5})\s*(?:以内|以下|内)/u);
    if (rangeLimit?.[1]) return rangeLimit[1];

    return null;
  }

  private extractPlatforms(message: string) {
    const platforms: string[] = [];
    const aliases: Array<[string, RegExp]> = [
      ['taobao', /淘宝|taobao/i],
      ['tmall', /天猫|tmall/i],
      ['jd', /京东|jd/i],
      ['dewu', /得物|dewu/i],
      ['pdd', /拼多多|pdd/i],
    ];
    for (const [platform, pattern] of aliases) {
      if (pattern.test(message)) platforms.push(platform);
    }
    return [...new Set(platforms)];
  }

  private extractBrand(message: string) {
    const aliases: Array<[string, RegExp]> = [
      ['Nike', /nike|耐克/i],
      ['Adidas', /adidas|阿迪/i],
      ['Puma', /puma|彪马/i],
      ['Anta', /anta|安踏/i],
      ['Li-Ning', /li[- ]?ning|李宁/i],
      ['New Balance', /new balance|nb|新百伦/i],
      ['ASICS', /asics|亚瑟士/i],
    ];
    return aliases.find(([, pattern]) => pattern.test(message))?.[0] ?? null;
  }

  private extractColor(message: string) {
    const aliases: Array<[string, RegExp]> = [
      ['black_white', /黑白|black\s*white|white\s*black/i],
      ['white', /白色|白鞋|white/i],
      ['black', /黑色|黑鞋|black/i],
      ['gray', /灰色|grey|gray/i],
      ['blue', /蓝色|blue/i],
      ['red', /红色|red/i],
      ['green', /绿色|green/i],
      ['brown', /棕色|brown/i],
    ];
    return aliases.find(([, pattern]) => pattern.test(message))?.[0] ?? null;
  }

  private extractShoeSize(message: string) {
    return /(?:鞋码|码数|穿|穿着|平时穿|尺码|size|wear)\s*(?:欧码|EU|is|:)?\s*(\d{2}(?:\.5)?)/i.exec(
      message,
    )?.[1] ?? null;
  }

  private buildFallbackAssistantMessage(filterPatch: Record<string, unknown>) {
    const parts: string[] = [];
    if (filterPatch.brand) parts.push(`品牌为 ${filterPatch.brand}`);
    if (filterPatch.color) parts.push(`颜色为 ${filterPatch.color}`);
    if (filterPatch.size) parts.push(`尺码为 ${filterPatch.size}`);
    if (filterPatch.stockOnly === true) parts.push('只看有货');
    if (filterPatch.priceMax) parts.push(`${filterPatch.priceMax}元以内`);
    if (filterPatch.shopType === 'flagship') parts.push('优先旗舰店');
    if (Array.isArray(filterPatch.platformsInclude)) {
      parts.push(`平台限定为 ${filterPatch.platformsInclude.join('、')}`);
    }
    if (filterPatch.sortRule === 'price_asc') parts.push('按价格从低到高');
    if (filterPatch.sortRule === 'rating_desc') parts.push('按评分优先');
    if (filterPatch.sortRule === 'delivery_asc') parts.push('按送达速度优先');
    return parts.length > 0
      ? `好的，已为您${parts.join('，')}筛选。`
      : '收到，我会按这条要求继续收拢商品池。';
  }

  private buildNonFilterAssistantMessage(
    intent: ConversationIntent,
    input: ConversationTurnParseInput,
  ) {
    const top = input.candidateSummary[0];
    const second = input.candidateSummary[1];
    if (intent === 'compare_candidates' && top && second) {
      return `当前前两项可以这样看：${top.title} 价格约 ${top.amount}${top.currency}，${second.title} 价格约 ${second.amount}${second.currency}。如果你重视低价先看价格更低的，如果重视稳妥度再结合店铺、库存和匹配原因判断。`;
    }
    if (intent === 'explain_result' && top) {
      return `这类结果主要是根据识别到的商品特征、当前筛选条件、平台库存和价格信号返回的。当前靠前的是 ${top.title}，价格约 ${top.amount}${top.currency}，库存状态为 ${top.stockStatus}。`;
    }
    if (intent === 'shopping_advice' && top) {
      return `从当前候选看，我建议先看 ${top.title}。它在现有结果里价格约 ${top.amount}${top.currency}，可以再结合库存、店铺类型和你的预算决定是否下单。`;
    }
    if (intent === 'ask_clarification') {
      return '我需要再确认一下：你是想让我给购买建议，还是要改变预算、平台、库存这些筛选条件？';
    }
    return '我在。你可以问我哪双更值得买、为什么推荐，也可以直接说预算、平台或库存要求来更新结果。';
  }

  private toOptionalAssistantMessage(value: unknown) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    if (trimmed === '已更新筛选条件。') return null;
    if (trimmed === '我需要更多信息才能继续筛选。') return null;
    if (trimmed === '收到，我会按这条要求继续收拢商品池。') return null;
    return trimmed;
  }

  private toIntent(value: unknown): ConversationIntent {
    return typeof value === 'string' && INTENTS.includes(value as ConversationIntent)
      ? (value as ConversationIntent)
      : 'refine_filter';
  }

  private toRecord(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  }

  private toStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }

  private toAssistantMessage(value: unknown, intent: unknown): string {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
    if (intent === 'ask_clarification') return '我需要更多信息才能继续筛选。';
    if (intent === 'shopping_advice') return '我会基于当前候选给你购买建议。';
    if (intent === 'general_chat') return '我在，可以继续问我商品选择或筛选条件。';
    return '已更新筛选条件。';
  }

  private toConfidence(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
    if (value < 0) return 0;
    if (value > 1) return 1;
    return value;
  }
}
