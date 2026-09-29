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
];

@Injectable()
export class StandardConversationIntentAdapterService implements ConversationIntentAdapter {
  constructor(
    @Inject(MODEL_ADAPTER)
    private readonly model: ModelAdapter,
  ) {}

  async parseTurn(input: ConversationTurnParseInput): Promise<ConversationTurnParseResult> {
    const parsed = await this.model.parseConversationTurn(input);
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
    return intent === 'ask_clarification' ? '我需要更多信息才能继续筛选。' : '已更新筛选条件。';
  }

  private toConfidence(value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
    if (value < 0) return 0;
    if (value > 1) return 1;
    return value;
  }
}
