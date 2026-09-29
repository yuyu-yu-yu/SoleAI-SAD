export type ConversationRole = 'system' | 'user' | 'assistant';

export type ConversationIntent =
  | 'refine_filter'
  | 'reset_filter'
  | 'ask_clarification'
  | 'compare_candidates'
  | 'explain_result';

export type ConversationMessageContract = {
  sessionId: string;
  turnIndex: number;
  role: ConversationRole;
  content: string;
  metadata: Record<string, unknown>;
  createdAt: string;
};

export type FilterPatchContract = {
  intent: ConversationIntent;
  filterPatch: Record<string, unknown>;
  filterRemove: string[];
  shouldResetPreviousFilters: boolean;
  assistantMessage: string;
  confidence: number;
  promptVersion: string;
  schemaVersion: string;
  raw: Record<string, unknown>;
};

export type EffectiveFilterState = {
  priceMin?: string | null;
  priceMax?: string | null;
  platformsInclude?: string[];
  platformsExclude?: string[];
  excludedProductIds?: string[];
  excludedCandidateItemIds?: string[];
  stockOnly?: boolean;
  sortRule?: string | null;
  timeConstraintDays?: number | null;
  raw?: Record<string, unknown>;
};
