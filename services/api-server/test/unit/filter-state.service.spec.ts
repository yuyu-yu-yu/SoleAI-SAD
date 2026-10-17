import { ConversationTurnParseResult } from '../../src/adapters/model/model-adapter.interface';
import { FilterStateService } from '../../src/modules/conversation/application/filter-state.service';

function parsed(
  patch: Record<string, unknown>,
  remove: string[] = [],
): ConversationTurnParseResult {
  return {
    intent: 'refine_filter',
    filterPatch: patch,
    filterRemove: remove,
    shouldResetPreviousFilters: false,
    assistantMessage: '已更新筛选。',
    confidence: 1,
    raw: {},
  };
}

describe('FilterStateService', () => {
  const service = new FilterStateService();
  const meta = {
    promptVersion: 'test',
    schemaVersion: 'test',
    outputSchemaVersion: 'test',
  };

  it('preserves unrelated filters when one condition changes', () => {
    const current = service.normalizeState({
      priceMax: '800',
      platformsInclude: ['jd'],
      stockOnly: true,
      brand: 'Nike',
    });

    const result = service.merge(current, parsed({ priceMax: '500' }), meta);

    expect(result.effectiveFilter).toMatchObject({
      priceMax: '500',
      platformsInclude: ['jd'],
      stockOnly: true,
      brand: 'Nike',
    });
  });

  it('removes a filter without resetting the remaining state', () => {
    const current = service.normalizeState({
      priceMax: '500',
      platformsInclude: ['taobao'],
      stockOnly: true,
    });

    const result = service.merge(current, parsed({}, ['stockOnly']), meta);

    expect(result.effectiveFilter.stockOnly).toBe(false);
    expect(result.effectiveFilter.priceMax).toBe('500');
    expect(result.effectiveFilter.platformsInclude).toEqual(['taobao']);
  });

  it('drops unsupported fields instead of persisting them', () => {
    const result = service.merge(
      service.defaultState(),
      parsed({ unknownFilter: 'unsafe', priceMax: '600' }),
      meta,
    );

    expect(result.droppedFields).toEqual(['unknownFilter']);
    expect(result.effectiveFilter.priceMax).toBe('600');
    expect(result.effectiveFilter).not.toHaveProperty('unknownFilter');
  });
});
