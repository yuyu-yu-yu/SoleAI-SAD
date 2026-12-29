import * as fs from 'fs';
import * as path from 'path';
import { performance } from 'perf_hooks';
import {
  ConversationTurnParseInput,
  ConversationTurnParseResult,
  ModelAdapter,
  ProductProfileResult,
} from '../../src/adapters/model/model-adapter.interface';
import {
  buildConversationFilterOutputSchema,
  CONVERSATION_FILTER_FIELDS,
} from '../../src/common/shopping/conversation-filter-definition';
import { extractShoppingFilterPatch } from '../../src/common/shopping/shopping-filter-heuristics';
import {
  EffectiveFilterState,
  FilterStateService,
} from '../../src/modules/conversation/application/filter-state.service';
import { SessionsService } from '../../src/modules/sessions/application/sessions.service';
import { StandardConversationIntentAdapterService } from '../../src/modules/turns/application/standard-conversation-intent-adapter.service';

function makeTurnInput(
  sessionId: string,
  turnIndex: number,
  message: string,
  effectiveFilter: EffectiveFilterState,
  profile: ProductProfileResult | null,
): ConversationTurnParseInput {
  return {
    sessionId,
    turnIndex,
    latestUserMessage: message,
    productProfile: profile,
    effectiveFilter,
    userMemoryContext: null,
    conversationSummary: null,
    recentMessages: [],
    candidateSummary: [
      {
        candidateItemId: 'Cand1',
        productId: 'p1',
        title: 'Nike Air Force 1 White',
        platformName: 'taobao',
        amount: '189',
        currency: 'CNY',
        stockStatus: 'in_stock',
        matchSummary: { displayScore: 0.91 },
      },
      {
        candidateItemId: 'Cand2',
        productId: 'p2',
        title: 'Adidas Stan Smith White',
        platformName: 'tmall',
        amount: '199',
        currency: 'CNY',
        stockStatus: 'in_stock',
        matchSummary: { displayScore: 0.89 },
      },
    ],
    prompt: { version: 'conversation-shoe-system-v1', systemPrompt: 'fixture' },
    outputSchema: {
      version: 'conversation-filter-output-v2',
      schema: buildConversationFilterOutputSchema(),
    },
    profileSchema: { version: 'shoe-profile-v1', schema: {} },
  };
}

async function verify() {
  const sessionId = 's-c3-continuous';
  const filterService = new FilterStateService();
  const meta = {
    promptVersion: 'conversation-shoe-system-v1',
    schemaVersion: 'shoe-profile-v1',
    outputSchemaVersion: 'conversation-filter-output-v2',
  };

  // Controlled model fixture that deliberately proposes an unsafe xianyu exclusion + invalid sortRule
  const deliberatelyWrongModel: Pick<ModelAdapter, 'parseConversationTurn'> = {
    parseConversationTurn: async (): Promise<ConversationTurnParseResult> => ({
      intent: 'refine_filter',
      filterPatch: {
        platformsExclude: ['xianyu'],
        sortRule: 'newest_desc',
      },
      filterRemove: [],
      shouldResetPreviousFilters: false,
      assistantMessage: '已为您按新品优先排序并排除闲鱼。',
      confidence: 0.91,
      raw: { provider: 'fixture_deliberately_wrong_model' },
    }),
  };
  const intentAdapter = new StandardConversationIntentAdapterService(
    deliberatelyWrongModel as ModelAdapter,
  );


  const fresh = filterService.normalizeState({searchPipelineMode:'light_tag_ann_fusion'});
  const input1 = '新品优先';
  console.log(JSON.stringify({input:input1,rule:extractShoppingFilterPatch(input1)}));
  for(const input of ['按上新时间排序','尽量帮我优先看今年上架的款式']) {
    const res = await intentAdapter.parseTurn(makeTurnInput(sessionId, 1, input, fresh, null));
    console.log(JSON.stringify({input,intent:res.intent,patch:res.filterPatch,rejections:res.rejectedOperations?.map(r=>r.code)}));
  }
  const filter = filterService.normalizeState({brandsInclude:['Nike'],preferences:{brands:['Nike']}});
  const parsed = await intentAdapter.parseTurn(makeTurnInput(sessionId, 2, '品牌不限', filter, null));
  const after = filterService.merge(filter,parsed,meta).effectiveFilter;
  console.log(JSON.stringify({input:'品牌不限',removed:parsed.filterRemove,was:filter.preferences,now:after.preferences,brandsInclude:after.brandsInclude}));
}
verify().catch(e=>{console.error(e);process.exitCode=1;});
