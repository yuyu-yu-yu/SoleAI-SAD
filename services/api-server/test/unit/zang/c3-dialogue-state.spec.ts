import { extractShoppingFilterPatch } from '../../../src/common/shopping/shopping-filter-heuristics';
import { FilterStateService } from '../../../src/modules/conversation/application/filter-state.service';
import { StandardConversationIntentAdapterService } from '../../../src/modules/turns/application/standard-conversation-intent-adapter.service';
import { runC3Experiment } from '../../../scripts/a3-zang/c3-dialogue-harness';

describe('C3 three-layer dialogue guard, defect fixes & continuous state alignment', () => {
  it('regression fix: extractShoppingFilterPatch("新品优先") does not exclude xianyu', () => {
    const patch = extractShoppingFilterPatch('新品优先');
    expect(patch.platformsExclude).toBeUndefined();

    // Explicit second-hand exclusion still excludes xianyu
    expect(extractShoppingFilterPatch('不要二手').platformsExclude).toEqual(['xianyu']);
  });

  it('regression fix: StandardConversationIntentAdapterService blocks ungrounded xianyu exclusion from deliberately wrong model output', async () => {
    const wrongModel = {
      parseConversationTurn: jest.fn().mockResolvedValue({
        intent: 'refine_filter',
        filterPatch: { platformsExclude: ['xianyu'], sortRule: 'newest_desc' },
        filterRemove: [],
        shouldResetPreviousFilters: false,
        assistantMessage: '已排除闲鱼并按新品排序。',
        confidence: 0.92,
        raw: { provider: 'fixture_wrong_model' },
      }),
    };
    const adapter = new StandardConversationIntentAdapterService(wrongModel as never);
    const baseInput = {
      sessionId: 's-c3-guard',
      turnIndex: 1,
      productProfile: null,
      effectiveFilter: {},
      userMemoryContext: null,
      conversationSummary: null,
      recentMessages: [],
      candidateSummary: [],
      prompt: { version: 'v1', systemPrompt: '' },
      outputSchema: { version: 'v2', schema: {} },
      profileSchema: { version: 'v1', schema: {} },
    };

    // Deterministic catch for "按上新时间排序" / "新款优先"
    const res1 = await adapter.parseTurn({
      ...baseInput,
      latestUserMessage: '按上新时间排序',
    });
    expect(res1.intent).toBe('ask_clarification');
    expect(res1.filterPatch).toEqual({});
    expect(res1.rejectedOperations?.[0]?.code).toBe('SORT_SIGNAL_UNAVAILABLE');

    // Model-branch guard when deterministic rule does not short-circuit
    const res2 = await adapter.parseTurn({
      ...baseInput,
      latestUserMessage: '尽量帮我优先看今年上架的款式',
    });
    expect(wrongModel.parseConversationTurn).toHaveBeenCalledTimes(1);
    expect(res2.intent).toBe('ask_clarification');
    expect(res2.filterPatch.platformsExclude).toBeUndefined();
    expect(res2.filterPatch.sortRule).toBeUndefined();
    expect(res2.rejectedOperations?.map((r) => r.code)).toEqual(
      expect.arrayContaining(['UNGROUNDED_PLATFORM_EXCLUSION', 'SORT_SIGNAL_UNAVAILABLE']),
    );
  });

  it('regression fix: removing brand clears both hard brand filters and soft brand preferences while keeping price & platform constraints', () => {
    const filterService = new FilterStateService();
    const current = filterService.normalizeState({
      brand: 'Nike',
      brandsInclude: ['Nike'],
      priceMax: '200',
      platformsExclude: ['xianyu'],
      preferences: { brands: ['Nike'] },
      searchPipelineMode: 'light_tag_ann_fusion',
    });

    const merged = filterService.merge(
      current,
      {
        intent: 'refine_filter',
        filterPatch: {},
        filterRemove: ['brand', 'brandsInclude', 'brandsExclude'],
        shouldResetPreviousFilters: false,
        assistantMessage: '已取消品牌限制。',
        confidence: 0.96,
        raw: {},
      },
      { promptVersion: 'v1', schemaVersion: 'v1', outputSchemaVersion: 'v2' },
    );

    expect(merged.effectiveFilter.brand).toBeNull();
    expect(merged.effectiveFilter.brandsInclude).toEqual([]);
    expect(merged.effectiveFilter.preferences.brands).toEqual([]);
    expect(merged.effectiveFilter.priceMax).toBe('200');
    expect(merged.effectiveFilter.platformsExclude).toEqual(['xianyu']);
    expect(merged.effectiveFilter.searchPipelineMode).toBe('light_tag_ann_fusion');
  });

  it('runs the full 6-step continuous C3 session and negative controls cleanly', async () => {
    const out = await runC3Experiment();
    expect(out.schemaSyncCheck.matchesRuntimeTypeScriptDefinition).toBe(true);
    expect(out.schemaSyncCheck.searchPipelineModeExcluded).toBe(true);
    expect(out.steps).toHaveLength(7);
    expect(out.negativeControls).toHaveLength(2);
    expect(out.allPassed).toBe(true);
  });
});
