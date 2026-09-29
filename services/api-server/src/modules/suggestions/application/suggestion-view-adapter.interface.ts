import { CandidateItem } from '@prisma/client';

export const SUGGESTION_VIEW_ADAPTER = Symbol('SUGGESTION_VIEW_ADAPTER');

export interface SuggestionViewAdapter {
  buildSuggestionsView(input: {
    items: CandidateItem[];
    degraded: boolean;
  }): Record<string, unknown>;
}
