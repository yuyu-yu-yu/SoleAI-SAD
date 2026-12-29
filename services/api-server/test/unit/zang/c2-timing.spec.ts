import { runC2Scenario, runC2Suite } from '../../../scripts/a3-zang/c2-timing-harness';

describe('C2 parallel timing & polling schedule (real SessionsService branches under virtual clock)', () => {
  it('reproduces the 40s reference schedule (44s serial, 5s first screen, 41s first ready poll, 43s refined) when deadline > 40s', async () => {
    const res = await runC2Scenario({
      runId: 'C2-TEST-REF',
      caseLabel: 'reference_40s_deadline_60s',
      labelsReadyMs: 40000,
      vectorReadyMs: 2000,
      searchDurationMs: 2000,
      extraWaitAfterVectorMs: 1000,
      detailedDeadlineMs: 60000,
      pollIntervalMs: 2000,
      maxPollAttempts: 20,
      waitPolicyLabel: 'custom_1s_wait',
    });

    expect(res.virtualTimingMs.serialFirstActionableMs).toBe(44000);
    expect(res.virtualTimingMs.parallelFirstActionableMs).toBe(5000);
    expect(res.virtualTimingMs.firstReadyPollMs).toBe(41000);
    expect(res.virtualTimingMs.refinedOrAbandonMs).toBe(43000);
    expect(res.virtualTimingMs.browsingGainOverSerialMs).toBe(39000);
    expect(res.pollAttempts).toBe(19);
    expect(res.finalTagStatus).toBe('ready');
    expect(res.screenOutcome).toBe('accepted_refined_fusion_list');
  });

  it('enforces the 30s background deadline control so a 40s label fails at 30s and cannot refine at 43s', async () => {
    const res = await runC2Scenario({
      runId: 'C2-TEST-DEADLINE',
      caseLabel: 'deadline_30s_control',
      labelsReadyMs: 40000,
      vectorReadyMs: 2000,
      searchDurationMs: 2000,
      extraWaitAfterVectorMs: 1000,
      detailedDeadlineMs: 30000,
      pollIntervalMs: 2000,
      maxPollAttempts: 20,
      waitPolicyLabel: 'custom_1s_wait',
    });

    expect(res.virtualTimingMs.parallelFirstActionableMs).toBe(5000);
    expect(res.virtualTimingMs.firstReadyPollMs).toBeNull();
    expect(res.virtualTimingMs.refinedOrAbandonMs).toBe(31000);
    expect(res.finalTagStatus).toBe('failed');
    expect(res.screenOutcome).toBe('kept_first_usable_screen_after_tag_failed');
  });

  it('runs the full 0.5s / 8s / 40s matrix and edge cases (manual edit, re-crop, empty refine, error)', async () => {
    const suite = await runC2Suite();
    expect(suite.scenarios).toHaveLength(12);
    expect(suite.deviceBenchmarkStatus.status).toBe('not_run');

    const byId = new Map(suite.scenarios.map((s) => [s.runId, s]));

    // 0.5s labels ready before vector (2s): immediate fusion at 4s with 0 polls
    expect(byId.get('C2-003')?.virtualTimingMs.parallelFirstActionableMs).toBe(4000);
    expect(byId.get('C2-003')?.pollAttempts).toBe(0);
    expect(byId.get('C2-004')?.virtualTimingMs.parallelFirstActionableMs).toBe(4000);

    // 8s labels: 1s wait gets first screen at 5s and refined at 11s; default 30s wait delays first screen to 10s
    expect(byId.get('C2-005')?.virtualTimingMs.parallelFirstActionableMs).toBe(5000);
    expect(byId.get('C2-005')?.virtualTimingMs.firstReadyPollMs).toBe(9000);
    expect(byId.get('C2-005')?.virtualTimingMs.refinedOrAbandonMs).toBe(11000);
    expect(byId.get('C2-006')?.virtualTimingMs.parallelFirstActionableMs).toBe(10000);
    expect(byId.get('C2-006')?.pollAttempts).toBe(0);

    // Manual edit to Nike before late 40s Adidas: Nike preserved & Adidas archived in recognizedProfileOriginal
    const manualEdit = byId.get('C2-009');
    expect(manualEdit?.screenOutcome).toBe('abandoned_stale_poll_kept_manual_nike');
    expect(manualEdit?.storedProfileAfterLateLabel).toEqual({
      brand: 'Nike',
      userEdited: true,
      recognizedOriginalBrand: 'Adidas',
    });

    // The 40 s case also depends on the actual wait configuration.
    expect(byId.get('C2-007')?.virtualTimingMs.parallelFirstActionableMs).toBe(32000);
    expect(byId.get('C2-007')?.finalTagStatus).toBe('failed');
    expect(byId.get('C2-008')?.virtualTimingMs.parallelFirstActionableMs).toBe(34000);
    expect(byId.get('C2-008')?.virtualTimingMs.refinedOrAbandonMs).toBe(42000);

    // Re-crop abandons old poll. Also assert the stored profile has no stale brand.
    expect(byId.get('C2-010')?.storedProfileAfterLateLabel?.brand).toBeNull();
    expect(byId.get('C2-010')?.screenOutcome).toBe('abandoned_stale_poll_kept_new_crop');

    // Empty refine accepted cleanly (distinct from tag_failed)
    expect(byId.get('C2-011')?.screenOutcome).toBe('accepted_confirmed_empty_refined_list');
    expect(byId.get('C2-011')?.finalTagStatus).toBe('ready');

    // Recognition error stops polling and keeps first screen
    expect(byId.get('C2-012')?.finalTagStatus).toBe('failed');
    expect(byId.get('C2-012')?.screenOutcome).toBe('kept_first_usable_screen_after_tag_failed');
  });
});
