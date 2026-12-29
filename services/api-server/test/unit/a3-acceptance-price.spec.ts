import { analyzeShoppingLanguage } from '../../src/common/shopping/shopping-language-analyzer';
import { extractShoppingFilterPatch } from '../../src/common/shopping/shopping-filter-heuristics';

describe('A3 price bounds across both rule paths', () => {
  it.each([
    ['预算不超过200元', undefined, '200'],
    ['不超过200元', undefined, '200'],
    ['不要超过 200 元', undefined, '200'],
    ['别超过200元', undefined, '200'],
    ['预算不超过二百元', undefined, '200'],
    ['200元以内', undefined, '200'],
    ['不低于150元', '150', undefined],
    ['超过200元', '200', undefined],
    ['预算至少150元，不超过200元', '150', '200'],
    ['150元以上，200元以内', '150', '200'],
  ] as const)('%s', (input, min, max) => {
    for (const patch of [analyzeShoppingLanguage(input).filterPatch, extractShoppingFilterPatch(input)]) {
      expect([patch.priceMin, patch.priceMax]).toEqual([min, max]);
    }
  });
});
