import { SessionsService } from '../../src/modules/sessions/application/sessions.service';

describe('image search pipeline fallback', () => {
  it('falls back to pure visual ANN when lightweight tags are unavailable', async () => {
    const service = Object.create(SessionsService.prototype) as Record<string, any>;
    service.identifyLightweightProfileOrNull = jest.fn().mockResolvedValue(null);
    service.searchFastAnnShoesWithFallback = jest.fn().mockResolvedValue({
      candidates: [],
      fallback: null,
    });

    await service.searchLightTagAnnFusionWithFallback({
      sessionId: 'sess_fallback',
      asset: { id: 'asset_1', bucketGroup: 'test', objectKey: 'shoe.jpg' },
      categoryHint: 'shoe',
      queryEmbedding: [0.1, 0.2],
      queryImageUrl: 'https://example.invalid/shoe.jpg',
      filters: { searchPipelineMode: 'light_tag_ann_fusion' },
    });

    expect(service.searchFastAnnShoesWithFallback).toHaveBeenCalledWith(
      expect.objectContaining({
        assetId: 'asset_1',
        embeddingKind: 'visual',
        queryEmbedding: [0.1, 0.2],
      }),
    );
  });
});
